# Port Manager Extension Specification

## 0. 제품 방향 전환: Logical Network Mode

Port Manager의 기본 제품 방향은 기존의 `요청 포트 -> 실제 포트` 재할당 방식에서, 터미널 창 또는 세션을 논리 네트워크에 붙이고 호스트 머신에는 사용자가 선택한 포트만 노출하는 방식으로 전환한다.

기존 라우팅, managed process, native hook, listen-failure rerun 기능은 레거시 구현으로 유지한다. 이 기능들은 마이그레이션과 호환성 검토를 위해 코드에는 남기되, 기본 UI와 Command Palette에서는 새 논리 네트워크 모델을 방해하지 않도록 숨긴다.

### 0.1 문제 재정의

포트 충돌이 발생한 뒤에 프로세스를 다시 라우팅하는 방식은 충분하지 않다. `bind()` 충돌이 이미 발생하면 대부분의 개발 서버는 에러로 종료되어 있고, 그 시점의 재실행 제안은 실패를 예방하지 못한다.

새 목표는 각 앱 또는 터미널 창/세션을 별도의 논리 네트워크에 넣어, 내부에서는 같은 포트 번호를 그대로 쓰고, 호스트에서 접근할 포트만 Port Manager가 명시적으로 노출하도록 하는 것이다.

예시:

```txt
A network
  frontend: 127.0.0.1:3004
  backend:  127.0.0.1:8004
  host exposure: localhost:3004 -> A network:3004

B network
  frontend: 127.0.0.1:3004
  backend:  127.0.0.1:8004
  host exposure: localhost:3005 -> B network:3004
```

이 구조에서는 A 프론트엔드가 `localhost:8004` 또는 설정된 backend URL로 접근할 때 A network 내부의 백엔드를 찾고, B 프론트엔드도 같은 `8004`를 사용하더라도 B network 내부의 백엔드를 찾는다. 사용자는 호스트 브라우저에서 A를 `localhost:3004`, B를 `localhost:3005`로 접근한다.

### 0.2 핵심 개념

#### Logical Network

하나의 앱, 워크스페이스, 클러스터, 또는 터미널 창/세션이 공유하는 독립 네트워크 컨텍스트다. 같은 Logical Network 안에서는 포트 `3004`, `8004` 같은 내부 포트가 그대로 유지된다.

#### Worktree-first Initialization

기본 사용자 모델은 **Git worktree 하나에 기본 Logical Network 하나**다. 한 worktree에
여러 네트워크를 추가할 수 있지만, 최초 사용자는 네트워크 생성, VS Code 창 attach,
셸 프로필 설치, Local DNS/TLS 설치를 각각 수행하지 않아야 한다. `Initialize This
Worktree` 한 작업이 worktree 이름 기반 네트워크를 생성 또는 재사용하고, `pm` 셸
통합을 설치하고, 현재 VS Code 창에 기본 네트워크를 적용하고, 브라우저 DNS/TLS를
준비한 뒤 실제 DNS responder와 macOS Keychain trust를 검증해야 한다. 완료 후에는
그 네트워크가 적용된 새 터미널을 열어야 한다.

초기화 중 관리자 승인이 취소되거나 일부 단계가 실패해도 생성된 network id를
worktree-scoped 상태에 즉시 보존해 재시도 시 중복 네트워크를 만들지 않아야 한다.
성공은 설정 파일의 존재가 아니라 패키지된 native runtime 실행 가능성, DNS daemon
heartbeat, resolver/loopback/hosts 상태, 읽을 수 있는 TLS key/certificate, 실제
Keychain trust 검증을 모두 통과한 뒤에만 표시한다. 특히 resolver 파일이나 hostname
marker만 신뢰하지 않고 macOS system resolver가 single-label/`.pm` hostname을 정확한
per-network loopback으로 해석하는지, signed leaf가 실제 hostname을 포함하는지,
Mach-O CPU가 현재 VS Code와 일치하고 hook dylib가 실제 preload되는지, 설치된 shell
script가 파싱되고 `pm`을 정의하는지까지 확인한다.

#### Isolated Worktree Creation

이미 생성된 worktree만 초기화하는 흐름과 별도로, 사용자는 `Create Isolated
Worktree` 한 작업에서 새 Git worktree/workspace, 전용 Logical Network, 현재
worktree의 Docker Compose 복사, 새 VS Code 창 attach를 완료할 수 있어야 한다.
기본 입력은 branch/worktree 이름 하나이며 대상 폴더는 현재 repository의 sibling으로
제안한다. 현재 network의 durable Compose attachment와 현재 repository 안에서 발견된
실행 중 Compose project를 복사 대상으로 자동 수집하며, Compose metadata가 없어서
복사할 수 없는 project는 최종 확인에서 숨기지 않고 이유를 표시한다.

Compose 복사는 원본 project를 유지하는 `copy` mode를 사용하고 stopped/no-port
service도 새 hidden project에 포함한다. source worktree 안의 Compose file, working
directory, bind mount는 target worktree의 대응 경로로 치환하며 repository 밖의
machine-shared path는 그대로 둔다. Git이 복사하지 않는 표준 Compose `.env`는 source
working directory에서 target 대응 경로로 최초 1회 복사하되 기존 target 파일은 절대
덮지 않는다. persistent volume/bind data는 point-in-time copy일 수
있음을 최종 modal에서 알린다. Git worktree가 복사하지 않는 uncommitted/untracked
변경도 같은 modal에 명시한다.

Git worktree가 생성된 뒤에는 target path와 network identity를 global retry state에
즉시 보존한다. 이후 network 생성, Compose copy, DNS/TLS 검증, 새 창 열기 중 실패해도
생성한 자원을 자동 삭제하지 않으며 동일 branch/path로 재실행하면 exact worktree와
network를 재사용한다. 새 창은 shared state startup 뒤 pending handoff를 읽어 전용
network를 현재 VS Code terminal default로 적용하고, 성공한 뒤에만 pending state를
제거하고 routed terminal을 연다.

#### Terminal Attachment

사용자가 선택한 터미널 창 또는 세션을 Logical Network에 연결하는 행위다. 내부 구현은 root PID, shell process group, tty 같은 low-level 식별자를 사용하지만, 사용자는 프로세스 목록이 아니라 터미널 창 title을 기준으로 창 단위 선택을 해야 한다.

#### Host Port Exposure

호스트 머신의 주소와 포트를 Logical Network 내부 주소와 포트로 연결하는 명시적 매핑이다.

```ts
type HostPortExposure = {
  id: string;
  networkId: string;
  hostAddress: string;
  hostPort: number;
  targetAddress: string;
  targetPort: number;
  protocol: "tcp" | "udp";
};
```

#### Compose Published Port Attachment

Docker Compose 같은 컨테이너 서비스가 이미 호스트 머신에 publish한 포트를 Logical Network의 내부 서비스 포트로 등록하는 행위다. 이 방식은 컨테이너를 터미널과 같은 실제 network namespace로 옮기지 않는다. 대신 Compose가 publish한 실제 host endpoint를 Port Manager route table에 기록해, 같은 Logical Network에 붙은 터미널/프로세스의 `connect(localhost:<logicalPort>)`가 해당 endpoint로 재매핑되게 한다.

예를 들어 A network의 Compose PostgreSQL이 container `5432`를 host `127.0.0.1:57001`로 publish했다면, Port Manager는 A network의 logical `15432 -> 127.0.0.1:57001` route를 등록할 수 있다. 그러면 A network 안의 클라이언트는 계속 `localhost:15432`를 사용한다.

Compose route는 같은 Logical Network에서 같은 logical port의 Host Access fallback보다 우선한다. 따라서 Compose가 떠 있으면 `localhost:15432`는 Compose PostgreSQL을 보고, Compose attachment가 제거되면 같은 주소는 다시 호스트 머신의 `15432` fallback을 볼 수 있어야 한다.

확장은 Docker/Podman에서 실행 중인 컨테이너와 Compose service의 published port를 탐색해 UI 후보로 보여줘야 한다. 사용자는 서비스 후보를 선택하고 Logical Network를 고르면, 해당 서비스가 publish한 모든 TCP 포트가 attachment로 등록되어야 한다. 이 탐색 후보는 일시적인 UI 상태이며, 실제 route 보장은 attachment가 생성된 뒤 `ComposeAttachment`와 agent route row가 담당한다.

Docker/Podman Compose attachment가 clone 방식이든 as-is 방식이든 Port Manager가 관리하는 Compose 프로젝트라면, attach 작업은 route row를 쓰기 전에 generated override YAML을 항상 새로 검증하고 갱신해야 한다. 기존 attachment를 재사용하는 경우에도 persisted mutation state를 신뢰해 파일 존재만 확인해서는 안 되며, 현재 logical network, attached project name, hidden publish host, container name rewrite가 반영된 override를 다시 생성해야 한다.

VS Code 확장 시작, shared network state reload, 사용자가 실행하는 stale routing repair, 그리고 network refresh 계열 작업은 durable registry, Docker/Podman의 live container 상태, generated Compose override YAML, compose routing TSV, agent route table의 정합성을 함께 점검해야 한다. registry에 없는 daemon route row나 scoped route table은 제거하고, registry에 남아 있는 Compose mutation은 override YAML과 routing table을 현재 상태에서 재생성해야 한다. generated 파일이 오래되었거나 누락된 경우에는 이전 세대의 routing을 계속 사용하지 말고 현재 network 상태에서 재작성하거나 실패 상태로 드러내야 한다.

globalStorage 또는 그 아래 generated routing 파일이 삭제된 상태에서 확장 host가 계속 살아 있으면, 복구는 in-memory/shared durable attachment 상태와 daemon의 live snapshot을 기준으로 shared network state 문서, route table JSON, host-access binding, compose routing TSV, terminal network selection, terminal hook script/runtime shim을 다시 생성해야 한다. 이미 attach된 native terminal은 marker 파일이 사라진 뒤 refresh로 attachment를 잃기 전에 현재 network script를 다시 source할 수 있어야 하며, 복구된 TSV는 live Compose route reconciliation 이후의 최신 route row를 기준으로 써야 한다.

Compose attachment를 non-destructive detach한 뒤 같은 hidden clone을 다시 attach하는 경로도 동일한 복구 지점이다. reattach는 기존 runtime container를 새로 mutate하지 않더라도 generated override YAML을 현재 globalStorage의 canonical `compose-overrides` 경로로 재생성하고, compose routing TSV와 daemon route row를 새 override 경로 기준으로 다시 써야 한다.

Docker/Podman discovery나 `docker compose config`가 일시적으로 실패하면 해당 Compose attachment는 durable registry에 남아 다음 refresh에서 재시도되어야 한다. 단, 실패한 attachment의 missing/stale generated override 경로는 shell wrapper나 native shim이 읽는 routing TSV에 배포하지 않아야 하며, 다음 성공적인 refresh는 error 상태를 해제하고 override YAML, TSV, daemon route row를 함께 복구해야 한다.

Docker CPU 부하를 줄이기 위해 자동 탐색은 lifecycle event를 우선 사용한다. 정상 이벤트 스트림이 사용하는 모든 runtime을 커버하면 전체 탐색은 5분 간격의 누락 복구용으로 수행하고, 스트림 장애나 runtime 혼용으로 커버가 불완전하면 기존 1분 탐색을 유지한다. 하나의 탐색 스냅샷을 후보 목록과 route reconciliation이 공유해야 한다. 이벤트 burst는 직렬 처리하되 처리 도중 발생한 마지막 변경을 빠뜨리지 않아야 하며, Compose label이나 알려진 container ID로 범위를 확인할 수 있으면 관련 네트워크만 override를 강제 검증한다. 정체성을 확인할 수 없으면 해당 runtime 전체를 검증한다. 재연결과 사용자의 명시적 새로고침은 주기 제한을 기다리지 않는다. startup, shared state reload, attach, stale routing repair의 기존 override 검증 보장은 유지한다.

공유 상태 reload는 Compose attachment의 추가·변경·삭제가 있는 네트워크만 runtime 조회와 override 강제 검증을 수행한다. 터미널 연결·표시 정보만 달라지거나 동일 Compose row의 순서만 바뀐 경우에는 정상 override를 다시 만들기 위해 Docker를 호출하지 않는다. 공유 document는 즉시 적용하고 느린 후속 작업은 직렬화하여 최신 변경을 한 번 더 처리한다. 한 갱신에서 이미 검증한 override를 TSV 배포 때문에 재검증하지 않으며, 누락 파일 복구와 실패한 범위의 후속 재시도는 유지한다.

#### Network Runtime Adapter

Logical Network를 실제 시스템에서 구현하는 어댑터다. VS Code 확장만으로 모든 플랫폼에서 임의 프로세스의 network namespace를 만들 수는 없으므로, 런타임 구현은 인터페이스 뒤에 둔다.

우선 검토 대상:

- Container runtime adapter: Docker, Podman, Colima, nerdctl 같은 컨테이너/VM 기반 격리
- Native socket hook adapter: 컨테이너를 띄우지 않고 attach 이후 실행되는 프로세스의 `bind/connect`를 pre-bind 단계에서 재매핑하는 컨테이너리스 격리
- OS native adapter: Linux network namespace, macOS pf/utun/launch wrapper, Windows WFP/Hyper-V/WSL 기반 구현
- Proxy adapter: 완전 격리는 아니지만 host exposure와 일부 outbound/inbound 라우팅을 제공하는 fallback

Logical Network runtime은 컨테이너, network namespace, 또는 native socket hook처럼 터미널 프로세스의 socket bind가 호스트 포트를 직접 점유하지 않게 만들어야 한다. 논리 네트워크에 속한 프로세스가 `127.0.0.1:3004`에 bind하더라도 그 포트는 호스트 namespace의 `3004`를 차지하면 안 된다. 호스트에서 접근 가능한 포트는 사용자가 만든 Host Port Exposure만 점유한다.

Logical Network 생성 시 사용자는 해당 네트워크가 사용할 runtime을 선택한다. Linux `Container` 선택지는 extension이 단일로 관리하는 전역 bridge network와 logical network별 network namespace holder를 사용하고, macOS/Linux `Borrowed Network` 선택지는 native socket hook을 사용해 선택한 터미널이 논리 네트워크를 빌리게 한다. 이 선택은 네트워크의 `runtimeKind`로 저장되며 attach/exposure 동작도 그 runtime을 따른다.

`Local TCP Proxy`는 Host Port Exposure를 구현하는 보조 adapter로만 사용할 수 있다. 이 adapter는 host port listener/proxy를 열 수 있지만, 터미널 창을 컨테이너 수준으로 격리하지 못하고 같은 내부 포트 재사용도 보장하지 못한다. 따라서 `Local TCP Proxy`를 Logical Network runtime으로 선택하거나 terminal attach 성공으로 표시해서는 안 된다. 격리 가능한 runtime이 없으면 Logical Network 생성 또는 attach 단계에서 명확히 실패해야 한다.

초기 격리 runtime은 Docker/Podman container adapter와 Native Socket Hook adapter다. Docker/Podman은 Linux에서만 extension 전역의 bridge network를 하나 만들고, 각 Logical Network마다 최소 holder container를 하나 두어 network namespace만 유지한다. terminal attach는 Linux에서 `nsenter --net`로 holder의 network namespace만 빌려 쓰며, 사용자의 파일시스템, 언어 런타임, shell 환경은 host terminal 그대로 유지해야 한다. macOS에서는 Docker Desktop의 Linux VM network namespace를 host 프로세스가 직접 빌릴 수 없으므로 Docker/Podman을 terminal attach runtime으로 사용하지 않는다. macOS의 Borrowed Network는 Native Socket Hook이 담당하며, 새 컨테이너를 만들지 않고 선택한 터미널 shell에 hook 환경을 주입한다. attach 이후 시작한 개발 서버만 Logical Network 내부 포트로 간주한다.

#### Logical Port Gateway

Native Socket Hook 기반 Logical Network의 클라이언트 라우팅 1차 경로다. Port Manager가 사용 중인 각 논리 포트를 `127.0.0.1`/`::1`에서 직접 점유(L4 mux)하고, accept한 연결마다 **소스 프로세스**를 식별해 그 프로세스가 속한 논리 네트워크의 백엔드로 L4 포워딩한다.

소스 식별은 연결의 루프백 4-tuple로 클라이언트 pid를 구하고, 그 프로세스(및 조상)의 환경에서 네트워크 스코프를 읽어 수행한다. 이 방식은 주소·포트가 환경변수, 셸 변수, 계산된 값 중 무엇으로 전달됐는지와 무관하므로, shell 구문을 파싱하지 않고도 `connect(localhost:<logicalPort>)`를 올바른 네트워크로 보낸다. 포트 번호는 보존되므로 페이로드(HTTP Host/TLS SNI) 인지가 필요 없다.

- 네트워크에 귀속된 클라이언트: 해당 네트워크의 route row가 있으면 그 백엔드로, 없으면 per-network loopback alias의 같은 포트로 합성해 포워딩한다.
- 식별되지 않은(non-network) 클라이언트: 브라우저, GUI 도구, 네트워크에 연결하지 않은 셸처럼 네트워크 소속이 없는 프로세스다. 이 연결은 모든 네트워크의 클라이언트와 같은 `127.0.0.1:<포트>`로 들어오므로, 연결만으로는 어느 네트워크를 뜻하는지 알 수 없다. 그래서 포트마다 네트워크를 추측하지 않고 다음 순서의 한 가지 네임스페이스로만 보낸다.
  1. 전역 네트워크(`127.1.0.1`)에 같은 포트로 열린 리스너
  2. **호스트 기본 네트워크** 하나가 그 포트로 제공하는 서비스(Compose 서비스 포트, 그리고 고정 프로토콜 포트의 route)
  3. network-less passthrough owner
  4. 위에 해당하는 대상이 없으면 연결을 거부한다(닫힌 포트와 동일 의미).

  호스트 기본 네트워크는 `portManager.hostDefaultNetwork` 설정(네트워크 id 또는 이름)으로 사용자가 정한다. 이 설정은 machine 범위이므로 워크스페이스가 덮어쓸 수 없고, 라우터를 어느 창이 소유하든 모든 창에서 같은 값을 쓴다. 값이 비어 있으면 네트워크가 하나뿐일 때만 그 네트워크를 기본으로 쓰고, 네트워크가 둘 이상이면 선택할 때까지 거부한다. `none`은 네트워크가 하나여도 거부한다. 라우터를 소유한 창의 터미널 연결 상태, 백엔드 리스너가 열린 순서, 네트워크 등록 순서는 대상 선택에 쓰지 않는다. 다른 네트워크의 서비스를 지정하려면 `<network>.pm:<포트>` 별칭이나 Host Port Exposure를 쓴다. macOS의 host-local pf 리다이렉트도 같은 호스트 기본 네트워크만 대상으로 삼는다. 이전의 cwd/유일-route 추측 fallback은 제거한다.
- 고정 프로토콜 포트: 네트워크 클라이언트가 라우트 없이 접근하면 fail-closed로 거부한다. 호스트가 실제로 그 포트를 점유 중이면 게이트웨이는 그 포트를 점유하지 않는다(never-evict).

게이트웨이가 논리 포트를 점유하는 동안 non-attached 터미널에서 시작된 서버가 같은 포트에 bind하면, hook이 그 서버를 고포트로 재배치해 passthrough owner로 등록한다. 게이트웨이는 `portManager.logicalPortGateway` 설정으로 끌 수 있으며, 끄면 in-process hook fast-path만 사용한다.

native TCP router와 raw Host Exposure helper는 연결마다 하나의 worker에서
양방향 64KiB 버퍼로 전달한다. helper당 기본 256개의 연결을 허용하되 listener와
OS fd 한도를 반영해 새 연결 admission을 줄이며, 초과 시 기존 연결을 끊거나 다른
네트워크를 추측하지 않고 새 연결만 거부한다. DNS와 모든 주소의 TCP connect는
기본 5초의 monotonic 준비 기한 하나를 공유한다. 숫자 주소는 DNS worker를 만들지
않고 같은 이름의 진행 중 조회는 공유하며, OS 조회는 최대 4개로 제한한다.
기한 뒤 반환된 결과는 새 upstream을 만들지 않는다. FIN은 버퍼를 배출한 뒤
반대편 쓰기로 전달하고 reset/error는 양쪽 자원을 정리한다. 준비 기한은 연결된
raw 세션의 유휴 시간에 적용하지 않는다. Node Host Exposure fallback도 연결
상한과 준비 기한, FIN 보존, 취소와 owner 종료의 수명 규칙을 따른다.
프로세스 귀속 캐시는 유효한 PID/시작 시각 쌍만 보관하고 실제 항목 상한을 유지하며,
조회가 잦아도 attachment 변경을 관측할 TTL을 연장하지 않는다. 귀속·완료된 target
캐시의 TTL은 monotonic 경과 시간으로 판단해 시스템 시계 역행으로 늘어나지 않는다.
TCP connect의 성공 반환과 TCP/TLS 준비 이벤트도 원래 기한을 다시 확인한다.
늦은 준비 이벤트가 overdue timer보다 먼저 실행돼도 upstream을 보존하거나
HTTP POST·upgrade handshake·raw 접두부를 보내서는 안 된다. 브라우저 연결의
기한 검사는 Node ClientRequest의 준비 이벤트 전송보다 먼저 적용한다.

native TCP helper의 control 출력은 연결 worker와 분리한 bounded FIFO를 사용한다
(최대 4,096프레임·payload 4MiB, 프레임당 1KiB). controller가 stdout 읽기를 멈춰도
응답의 monotonic 기한이 계속 흐르고 만료된 연결은 회수되어야 한다. 부분 전송
프레임은 제거하지 않으며, 같은 control stream이 복구된 뒤의 늦은 응답은 새
target을 만들지 않는다. 이미 연결된 TCP 데이터 흐름은 control 정체로 종료하지
않는다. wall-clock 변경이나 timer보다 먼저 실행된 완료 signal도 기한을 연장하지
않도록 최종 완료 시각을 확인한다.

확장 호스트 하나와 그 proxy 자식 helper는 **한 공통 자원 예산**을 사용한다.
Host Exposure·Host Gateway·Browser Proxy·Logical Router의 기본 전체 상한은
listener 용량 256, client/upstream 용량 각각 1,024, native helper 16,
DNS 작업 용량 32, 실제 route resolver 작업 64, HTTP 활성/대기 각각 256,
유휴 HTTP socket 64, native PID 승인 대기 512, 제어 payload 2MiB,
native 자식 조사 메모리 9MiB다. 보호된 네트워크의
broker·supervisor·private terminal control도 같은 예산을 사용한다. 이 회계는 별도 확장 호스트/daemon·사용자 앱·kernel
backlog를 포함하지 않는다. 다중 자원 admission은 원자적이며 실패·취소·종료
경합에서 lease를 두 번 반환해도 추가 용량을 만들면 안 된다.

보호된 broker는 시작 전 client 64, TCP handle 128, PID 승인 작업 64와
wire buffer 281,856 bytes를 보수적으로 예약한다. supervisor는 helper 1, 승인 작업 1,
wire 4KiB와 shutdown census의 고정 peak 589,824 bytes를 시작 전에 예약한다.
census 메모리는 부모가 살아 있는 동안 admission에 포함하며 실제 자식 회수 증명까지
반환하지 않는다. 관리 연결 취소와 전체 자식 회수는 서로 다른 완료 조건이다.
8초 뒤에도 자식 회수가 불확실하면 supervisor를 강제 종료하거나 lease를 반환하지 않고
오류로 유지한다. terminal control은 listener 1과
연결당 request 8KiB·대기 output 128KiB를 예약하며 실제 socket close에 반환한다.
SCM_RIGHTS의 일시적 최대 512 FD와 정책 읽기 65,538 bytes·8KiB bitmap은 native
프로세스의 별도 고정 경계다. RSS 96MiB·FD 8의 장시간 검증 기준은 변경하지 않는다.

native는 시작 전에 worker/upstream 용량 각 기본 32와 DNS 용량 기본 2를
예약하고 같은 상한을 child env로 전달한다. 예약은 유휴 helper에도 보수적으로
적용하며 실제 exit/spawn 실패 전 반환하지 않는다. 새 helper가 예산에 들어가지
못하면 Node fallback도 같은 예산을 적용한다. native router의 dual-stack LISTEN은
용량 2를 예약하고 실제 CLOSED/실패/exit 확인으로 반환한다. reopen은 이전
CLOSE 확인 뒤 시작하며 listener retire는 기존 스트림의 용량을 해제하지 않는다.

Node proxy DNS는 진행 중 같은 lookup 조건만 공유하고 OS 호출을 전체 broker에서
기본 4개로 제한한다. 취소는 client callback만 제거하고 OS 작업 슬롯은 실제
완료까지 유지한다. 늦은 성공/실패를 소비하되 canceled socket을 target에 연결하지
않는다. 숫자 주소와 Node의 IPv4/IPv6 fallback을 보존하고 완료 DNS 결과를
cache하지 않는다. 실제 route resolver도 timeout 뒤 아직 끝나지 않은 작업을
계속 계산하며, shared Promise의 canceled client callback은 분리한다.

호스트명 listener bind도 같은 DNS broker를 사용하며 5초 준비 기한을 가진다.
기한 초과 뒤 OS lookup이 늦게 끝나도 새 listener를 만들지 않고 실제 완료까지
DNS 슬롯을 유지한다. 동기 bind 오류도 listener 예약을 반환한다.

HTTP 전역 admission·upstream·DNS 예산 초과는 503이고 POST 자동 재전송은 없다.
raw 초과는 새 연결만 거부한다. 유휴 HTTP pool만 공통 상한과 30초 보관 기한으로
정리하고 활성 SSE/WS/raw를 퇴출하지 않는다. Node socket 용량은 실제 close로
반환한다. 부모→native control payload는 전체 512KiB·helper별 64KiB로 제한하며
1KiB 이내 단일 프레임의 부분 전송 경계를 보존한다. enqueue하지 못한 LISTEN은
예약을 반환하고 CLOSE는 가용 용량 때 재시도하되 확인 전 예약을 반환하지 않는다.

hook의 `bind`는 서버를 per-network loopback alias로 옮기는 in-process 재작성을 계속 담당한다(프로세스 밖에서는 불가능). preload를 잃은 서버(보호 경계 뒤 절대경로 `#!` 인터프리터)는 alias bind를 못 받아 같은 포트 다중 네트워크 격리가 서버 측에서 깨질 수 있으며, 이는 명시적 실패로 드러난다.

터미널·외부 셸·attach 스크립트의 preload와 hint는 확장 버전 디렉터리가 아니라
`~/.portmanager/runtime/<OS>-<CPU>/media/native/`의 고정 hook 사본을 가리킨다.
확장 업데이트가 이전 VSIX를 삭제해도 이미 실행 중인 launcher의 자식이 누락 dylib로
즉시 종료되어서는 안 된다. 사본 갱신은 atomic rename으로 기존 프로세스가 매핑한
바이너리를 보존하며, 사본 생성 실패 시 버전 디렉터리로 조용히 fallback하지 않는다.

`bind(..., port=0)`은 예외다. 커널이 고른 ephemeral 포트는 호스트에서 이미 유일하므로
주소까지 per-network loopback으로 옮겨도 포트 재사용 이득이 없다. 이 좌표는 raw
localhost에 유지하고 네트워크 스코프 route만 등록한다. 그러면 Electron helper,
디버거, OAuth callback처럼 포트를 IPC로 전달받는 hookless 자식도 프록시 준비
타이밍 없이 같은 좌표를 사용할 수 있고, hooked 형제 프로세스는 등록된 route로
동일 좌표를 찾는다.

고정 포트 개발 서버는 clone 격리를 위해 계속 per-network endpoint에 bind한다.
다만 서버를 연 launcher가 곧바로 hookless/protected 자식을 시작하면서 환경변수로
`http://localhost:<logicalPort>` 같은 절대 URL을 넘기는 경우, exec 경계는 그
launcher의 **이미 확정된 in-memory route**가 있는 URL만 실제 host/port로 치환한다.
따라서 호환 logical-port router의 비동기 게시를 기다리지 않고 첫 요청부터 서버에
도달하며, Electron 같은 특정 앱이나 5173 같은 특정 포트를 알 필요가 없다.
`localhost`, `127.0.0.1`, `[::1]` URL authority를 지원하고 route 없는 URL과 다른
네트워크로 넘기는 환경은 그대로 둔다. same-port alias는 자식 훅 유지 여부와 무관하게
안전하게 치환하고, actual port까지 달라지는 route는 자식 환경에 preload가 없어
hookless임이 확정된 경우에만 치환해 이중 라우팅을 막는다. opt-out은
`PORT_MANAGER_CHILD_LOOPBACK_URL_REWRITE=0`이다.

`portManager.preservedListenPorts`는 단순 listen 포트 보존이 아니라 host-local
rendezvous 예외다. 목록의 포트는 모든 논리 네트워크에서 `bind/connect` 모두 raw
localhost를 사용한다. 기본값은 singleton ADB server 포트 `5037`이며, 일반 브라우저
개발 서버 포트는 clone 격리를 유지하도록 기본 목록에 넣지 않는다. 또한 address-only
connect는 per-network route와 명시적 Host Access를 먼저 조회하고, 둘 다 없을 때만
per-network loopback의 동일 포트로 합성한다.

per-network loopback alias는 호스트 전역 `lo0`에 존재하므로(macOS엔 per-process 인터페이스 네임스페이스가 없다) 아무 프로세스나 `getifaddrs`(= `os.networkInterfaces()`)로 다른 네트워크의 alias를 열거할 수 있다. hook은 `getifaddrs`도 interpose해, 네트워크 스코프가 있는 프로세스에는 `127.0.0.1`과 **자기 네트워크 alias**만 남기고 다른 네트워크의 `127.x` alias를 인터페이스 목록에서 감춘다(스코프 없는 프로세스는 전체 뷰 유지). 감춘 항목은 연결 리스트에서 떼어 낸다. 예전처럼 항목을 남긴 채 `ifa_addr`만 NULL로 비우면, NULL 주소를 건너뛰지 않는 호출자(예: Chromium Network Service)가 시작하자마자 반복해서 죽는다. 리스트 머리는 바꾸지 않으므로 호출자의 `freeifaddrs`는 그대로 안전하다. Darwin과 glibc는 리스트 전체를 머리가 소유한 한 블록으로 할당하므로 떼어 낸 항목도 함께 해제되고, 머리가 감출 대상이면 다음 항목의 내용을 머리에 복사한다. 항목마다 따로 할당하는 libc(musl 등)에서는 떼어 낸 항목을 해제하지 않고 둔다. 이중 해제보다 작은 누수가 안전하기 때문이다. 이로써 격리된 터미널의 도구(예: vite)는 남의 네트워크 loopback을 알지 못한다.

호스트 브라우저용 경로는 네트워크마다 별도의 브라우저 대역 loopback alias(`127.112~143`)와 DNS 별칭·개발 인증서를 두고, 각 네트워크 포트를 그 alias 위에서 **단일 프로토콜 스니핑 리스너**로 노출한다. 리스너는 연결의 첫 바이트로 분기한다: TLS ClientHello(`0x16`)는 개발 인증서로 종단해 HTTP로 프록시(Host 재작성·응답 본문 오리진 재작성)하고, 평문 HTTP 요청줄은 동일하게 HTTP로 프록시하며, 그 외는 raw TCP로 그대로 포워딩한다. DNS endpoint는 browser alias와 별도로 그 network의 routed loopback alias를 응답 rewrite metadata로 유지한다. 따라서 `localhost`/표준 loopback 또는 그 정확한 routed alias를 authority로 쓰는 본문·헤더와 OAuth `Location` redirect(포트 생략 포함)는 현재 DNS public origin으로 돌아가며, 다른 network의 loopback 및 관련 없는 host는 바꾸지 않는다. 포트가 HTTP인지 raw인지 미리 분류하지 않으므로, 컨테이너(Docker Compose) 웹 서비스처럼 명령어 문자열로 웹 여부를 알 수 없는 경우에도 브라우저 HTTPS가 동작하고(이전에는 평문 노출로 `ERR_SSL_PROTOCOL_ERROR`), 같은 alias의 데이터베이스 등 raw 프로토콜은 raw 경로로 계속 동작한다.

Local DNS responder(UDP `127.0.0.1:53153`)는 VS Code 창이 아니라 **공유 라우팅 데몬이 소유**한다. 창 소유 responder는 소켓 수명이 한 창에 묶이는 반면 레코드 갱신은 cross-window owner lease를 따라가므로, owner가 다른 창으로 넘어가면 소켓을 쥔 강등된 창의 테이블이 동결되어 이후 생성·attach된 네트워크가 NXDOMAIN이 된다. 모든 창은 전체 레코드 집합을 데몬에 idempotent full-replace로 push하고(owner 여부와 무관), push에는 durable shared-state revision과 문서 경로를 포함한다. 데몬은 현재 문서 revision만 적용하고 같은 revision replay는 성공 처리하며, 지연된 revision·문서 없는 writer·authoritative fence 뒤의 unversioned writer는 마지막 테이블을 보존한 채 `applied:false`로 거절한다. 레코드와 fence는 route table 옆에 원자적으로 영속화되어 데몬 재시작과 확장 미실행 구간에도 응답을 유지하며, 구버전 확장 창이 포트를 놓을 때까지 UDP bind를 재시도한다.

native hook의 route 파일 캐시는 명시적 `expiresAtMs`(legacy 파일은 mtime TTL)와 최초 관측한 monotonic 잔여 수명을 함께 적용한다. warm 조회·동시 cold reader·시계 역행으로 수명을 연장하지 않는다. device/inode와 nanosecond mtime/ctime·size로 파일 정체성을 확인해 크기·mtime이 같은 atomic 교체도 반영한다. warm point 조회는 전체 route 배열을 할당·복사하지 않고 stable 양방향 포트 인덱스를 사용하며, entry capacity·route 배열·인덱스를 합한 retained 메모리는 16MiB 이하다. eviction은 일반 파일 재조회로 복구하고 network·방향·cwd·Compose 우선순위는 유지한다. 임시 sender 예약보다 새 authoritative listen route를 우선하되 프로세스 자신의 살아 있는 listener mapping은 유지한다. 만료는 새 연결에 적용하며 이미 열린 TCP·HTTP·SSE 연결을 종료하거나 재전송하지 않는다.

Browser URL/proxy 갱신도 같은 durable snapshot으로 DNS를 게시해 version 없는 요청이 최신 게시를 밀어내지 않아야 한다. 새 revision과 fence rejection 뒤의 최신 문서는 이전 요청의 retry backoff 없이 전송하고, 동일 문서의 반복 실패만 backoff한다. Browser TCP listener 준비는 DNS 동기화 응답을 기다리지 않아야 하며, DNS가 이미 정상인 새 서버/재시작 경로를 daemon 재연결 대기 때문에 지연시키면 안 된다.

DNS 게시 확인과 진단의 출처는 PID와 startedAt을 함께 사용한다. 새 daemon 수명이나 더 최신의 responder-down 관측은 같은 revision도 다시 게시하고, 이전 수명의 응답·오류와 dispose 뒤 완료는 현재 확인 상태를 바꾸지 못한다. 같은 수명·revision의 진행 중 요청은 하나로 합치되 새 revision·수명은 이전 backoff를 기다리지 않는다. 사용자가 명시적으로 정지한 daemon은 background DNS retry로 시작하지 않으며 명시적 start/restart에서 최신 레코드를 다시 게시한다.

라우팅 초기 복구 완료도 daemon PID와 startedAt에 묶는다. DNS/event 재연결이 먼저 완료되어도 새 daemon 수명은 authoritative listener scan과 route 파일 게시를 한 번 완료해야 하며, 이전 수명의 늦은 완료는 새 수명을 확인하지 못한다. 정상 warm 수렴은 추가 full scan을 만들지 않는다. 준비되지 않았거나 실패한 관측으로 기존 gateway claim·logical router·browser listener를 정리하지 않되 새 endpoint 준비와 DNS 게시는 독립적으로 진행한다. 명시적 Stop은 controller 키 옆 private 표식으로 창·확장 reload 사이에 공유하고 자동 시작·RPC·복구가 해제하지 못한다. Start/Restart만 관측한 정지를 해제하며 늦게 완료된 Restart는 이후 다른 창의 Stop을 지우지 못한다. 자동 교체의 일시적인 종료는 사용자 Stop 표식을 만들지 않으므로 실패·확장 host 종료 후에도 자동 복구를 재시도할 수 있다.

native background listener scan은 monotonic 기한을 사용한다. 최초 예정 시각은 시작 후 3초, due scan의 I/O 병합 지연은 최대 2초이며 한 번 시작한 비동기 scan은 새 control I/O 때문에 중단·재연기하지 않는다. 이 기한은 OS 명령 완료 시간이 아니라 scan 시작 기한이다. event 구독자가 없는 유휴 daemon은 scan하지 않고 정상 완료 뒤 5분 주기를 유지한다.

네이티브 DNS 응답은 OS listener scan/repair의 대기를 공유하지 않는 전용 실행 흐름에서 처리한다. revision 검증·영속화는 별도 게시 worker가 담당하고, control thread가 완성된 레코드 집합만 짧은 임계 구간에서 교체한다. 최대 4,096개 레코드는 입력 순서로 영속화하고 정규화 후 첫 중복을 우선하며 응답 TTL은 1초다. 별도 불변 포인터 인덱스의 O(log n) 조회를 사용하고 인덱스와 레코드를 함께 교체·회수한다. 64비트에서 최대 32KiB인 인덱스도 기존 DNS 게시 예산에 포함한다. 실행 중 인덱스 할당 실패는 이전 정상 테이블을 보존하고, 시작 시 영속 레코드 인덱스의 할당 실패만 선형 조회로 fallback한다. 종료와 재바인딩은 응답 작업 종료 후 소켓과 테이블을 회수해야 한다. 스레드가 있는 daemon의 managed child는 argv/env를 fork 전에 준비하고 exec까지 async-signal-safe 호출만 사용한다.

실행 중 route 파일 게시와 DNS 영속화는 서로 독립된 직렬 실행 흐름에서 처리해 파일 I/O가 상태 조회·제어 요청·기존 DNS 답변을 막지 않아야 한다. route 변경은 idle 40ms 또는 최초 미수집 변경의 250ms 기한에 불변 사본을 예약하며, 지속적인 입력도 기한을 연장하지 않는다. 진행 중인 쓰기 뒤에는 최신 사본 하나만 병합하고 새 변경은 별도 예약 기한을 시작한다. 파일시스템 완료 시간은 이 예약 기한에 포함하지 않는다. TTL heartbeat는 유지한다. `flushRouteTables`·noncompact allocation·`repairRoutingState`는 파일 반영 후에만 성공을 반환하며 이전 사본 완료가 새 변경을 소거하면 안 된다. repair 강제 재작성과 writer generation 검증은 병합 후에도 유지하고, route generation·DNS authority는 rename 직전에 재확인한다. DNS 후속 작업은 앞선 완료가 반영된 revision을 기준으로 판정한다. route 사본은 진행 중인 것과 최신 대기 사본을 합해 256MiB, DNS 사본은 진행 중인 작업을 포함해 32개·32MiB로 제한한다. 부분 게시·삭제 실패는 이전 경로와 새 경로를 모두 보관해 재시도에서 정리를 이어간다. 응답 대기는 연결당 128개·전체 1,024개·payload 8MiB로 제한한다. 큐 진입부터 8초가 지나면 성공을 반환하지 않으며 기한 초과·종료 뒤 반환된 작업은 commit 전에 취소를 확인한다. 커널 파일 호출의 강제 중단에 의존하지 않고 daemon 종료가 해당 작업의 join에 묶이지 않아야 한다.

새 DNS 게시와 상태 조회도 OS scan 완료를 기다리지 않아야 한다. `lsof`/fallback `ps`는 기한·출력 크기·동시 실행 수를 제한한 비동기 subprocess로 실행하고, 같은 socket의 다른 RPC는 응답 id로 독립 처리한다. stop/remove 같은 topology 무효화는 이전 관측을 폐기한다. 등록은 변경된 process의 revision으로만 보호하고 전체 스캔을 재시작하지 않는다. 관측 시작 이후 등록된 행은 이전 결과로 소유자·missing 상태를 바꾸지 않으며, 캐시에서도 이전 PID를 중복 process로 만들지 않는다. 동일 등록은 시작 시각과 revision을 유지한다. state 적용은 control thread에서만 수행한다. 실패·기한 초과의 부분 결과는 기존 정상 관측이나 살아 있는 route를 지우는 근거로 사용하지 않는다. 읽기 취소는 조회를 정리하되 이미 접수한 send-only mutation은 완료해야 한다.

느린 socket 수신자가 새 DNS 게시·상태 조회를 지연시키면 안 된다. 응답·snapshot·control 명령은 연결별 FIFO로 대기시키고 단일 poll loop에서 nonblocking 부분 전송한다. 출력 작업은 연결당 64KiB, 전체 turn당 256KiB 또는 5ms로 제한한다. 대기 한도는 연결당 8MiB·128프레임, 전체 payload 64MiB·16,384프레임이며 프레임 대기는 1초를 넘기지 않는다. 한 바이트도 보내지 않은 snapshot만 최신 것으로 병합하고, 부분 프레임과 응답은 보존한다. 제어 명령은 전체 전송 후 성공을 알리며 중도 단절은 실패로 반환한다. 상대가 쓰기 방향만 닫았을 때와 daemon 종료 때도 기존 기한 안에서 남은 응답을 전송한다.

Browser route가 없을 때는 한 번 갱신한 snapshot으로 route와 network-scoped listener를 함께 판정한다. 같은 client 연결의 동시 refresh는 하나로 합치고, 새 서버 등록을 지연시키는 miss cache를 두지 않는다. command 분류는 PID별로 합치되 프로세스 정체성이 바뀌면 이전 결과를 재사용하지 않는다.

HTTP 응답의 localhost origin 재작성은 스트리밍을 유지해야 한다. URL·UTF-8 청크 경계와 기존 네트워크별 재작성 규칙을 보존하고, downstream backpressure 및 브라우저 취소를 upstream으로 전달한다. 재작성으로 본문 길이가 달라질 수 있으면 기존 Content-Length를 제거한다. route watcher는 이름이 알려진 변경 파일만 다시 읽고 TTL 만료를 별도로 관측하며, 초기화·이벤트 이름 누락·watch 재연결에서는 전체 파일을 조회한다. 실제 route 적용에 사용하는 snapshot reader는 매번 파일을 새로 읽는다.

Browser proxy는 경로 조회와 TCP/TLS 연결 준비를 각각 제한된 시간 안에 끝내야 한다(기본 10초/5초). HTTP 준비 시간 초과는 504, 일반 연결 실패는 502로 응답하며 요청을 자동 재전송하지 않는다. 브라우저 취소·owner 인계 후 늦게 반환된 route는 HTTP/WebSocket/raw 모두 새 upstream 연결을 만들면 안 된다. 연결 준비 제한은 socket 할당 후 connect/secureConnect까지에만 적용하고, pool 대기·연결된 앱의 응답 대기·업로드·SSE·WebSocket·raw 세션의 유휴 시간에는 적용하지 않는다. keep-alive 재사용 socket은 이미 준비된 것으로 취급한다.

HTTP pool admission은 별도의 대기 기한(기본 10초)과 개수 제한(upstream origin마다 동시 64개·대기 128개)을 둔다. 대기 초과는 504, 대기열 포화는 503이며, 취소·만료된 요청을 나중에 upstream으로 보내지 않는다. 대기열은 `ClientRequest` 생성 전에 관리하고 취소 시 즉시 제거한다. 이미 연결된 SSE 등 장기 응답은 이 대기 기한으로 종료하지 않는다. 실제로 기다린 요청은 전송 직전에 경로를 다시 조회하고 host/port/protocol 변경 시 새 origin의 admission을 거친다. 재조회와 origin 이동이 최초 대기 기한을 연장하면 안 되며, 이미 보낸 요청을 재전송하지 않는다.

브라우저 TCP listener는 프로토콜 판별 이전부터 기본 256개 연결 상한을 둔다.
이 상한은 아직 조용한 클라이언트, TLS 준비, route 대기, raw/upgrade를 함께 포함한다.
초과 연결은 조회·인사말 probe 전에 거부하고 이미 연결된 세션은 유지한다.
확장 호스트가 바빠 Promise 완료가 만료된 timer보다 먼저 실행되어도, 조회 결과의
monotonic 기한을 다시 검사해 늦은 upstream 연결과 POST 전송을 차단한다.

프로토콜 스니핑은 TCP 패킷 경계에 의존하지 않는다. HTTP method가 여러 청크로 나뉘어도 기존 Host/origin 재작성을 유지하도록 최대 8바이트의 접두부를 조합한다. HTTP인지 아직 판정할 수 없는 접두부는 기본 1초까지만 기다린 뒤 보관한 바이트 그대로 raw 경로로 전달하고, 판정 중 FIN을 받은 모호한 접두부도 raw head로 전달한다. reset·취소는 타이머와 접두부를 정리한다.

서버가 먼저 인사말을 보내는 TCP 프로토콜도 alias를 통해 연결되어야 한다. 클라이언트가 기본 100ms 동안 침묵하면 upstream 연결을 준비하되, 서버 데이터가 도착해야 raw로 확정한다. 먼저 클라이언트 바이트가 도착하면 준비 연결을 취소하고 HTTP/TLS 판별을 유지한다. 첫 서버 데이터와 이후 양방향 바이트를 유실 없이 전달하고, 취소·owner 인계 뒤에는 연결을 만들지 않는다. 인사말 전 EOF는 대기 클라이언트와 준비 소켓을 함께 정리한다. raw/upgrade의 FIN은 한 방향 종료로 전달하고 반대 방향의 응답과 write buffer는 끝까지 비운다. 오류·reset·owner 해제는 양쪽을 정리한다.

Browser listener 준비는 프로토콜 판별에 사용하지 않는 프로젝트 파일을 조회하지 않는다. Fallback route shard는 폴더당 한 번 열거하고 제한된 수로 병렬 읽되, network table과 port shard의 기존 우선순위 및 만료 정책을 유지한다. Bind 전 점유 확인에는 짧은 제한 시간을 두어 응답 없는 alias 하나가 다른 네트워크의 listener 준비를 무기한 막지 않아야 한다.

Browser bind 실패는 짧은 초기 지연 뒤 자동 재시도하고, 연속 실패할 때만 대기 시간을 늘린다. 재시도 전에 현재 owner lease와 최신 desired endpoint를 확인하며, 제거·소유권 인계·종료 후에는 재생성하지 않는다. 주소나 후보 포트가 바뀐 endpoint에 이전 실패의 대기시간을 적용하지 않는다. 독립적인 bind는 최대 8개씩 병렬 준비하되 같은 bind 좌표의 후보 우선순위는 유지한다. TLS key/certificate와 지문은 한 번의 reconciliation에서 공통으로 사용하고, 교체 중 읽기·파싱 실패는 기존 연결을 끊지 않는다.

Browser owner는 생성된 network route table과 port shard의 생성·원자적 교체·삭제를 감지해 daemon 이벤트 누락 시에도 proxy를 재동기화한다. 짧은 고정 구간으로 변경 신호를 합치고 실제 라우팅 내용이 같은 heartbeat는 갱신을 유발하지 않는다. 소유권을 잃으면 watcher와 진행 중인 읽기의 callback을 해제하며, watcher 장애 시 기존 주기적 reconciliation이 복구 경로로 남는다.

Diagnostics UI는 **Repair Local DNS** 작업을 제공해야 한다. 이 작업은 캐시된 진단 대신 `lo0`를 새로 조회하고 `/etc/resolver`, `/etc/hosts`, dev TLS 인증서를 다시 읽어, root 소유 상태가 별칭 → loopback 매핑과 실제로 어긋난 경우(새로 생겼거나 이름이 바뀐 별칭, hosts에 남은 이전 주소, 사라진 `lo0` alias, 인증서 누락·만료·hostname 미포함)에만 관리자 승인 아래 설치 스크립트를 멱등적으로 다시 적용한다. loopback 주소는 네트워크 id에서 결정되므로 매핑이 그대로이면 관리자 비밀번호를 묻지 않고, Local DNS responder 레코드 재동기화, login keychain 신뢰 복구, 브라우저 proxy 재동기화만 수행한 뒤 macOS getaddrinfo로 검증한다. Keychain 신뢰 캐시 만료(`checking`), 실패한 `lo0` 조회, 인증서 갱신 창(만료 전 30일), getaddrinfo 검증 실패는 권한 상승 사유가 아니다. 권한 없는 복구가 실패해도 자동으로 권한을 요청하지 않으며, 사용자가 명시적으로 선택한 경우에만 관리자 권한 재적용(DNS 캐시 재시작 포함)을 실행한다. macOS 재부팅으로 비영속 `lo0` alias만 사라진 경우에는 최초 설치를 지우거나 네트워크별 작업을 반복하지 않고 관리자 승인 1회로 복구되어야 한다.

재부팅하면 `/etc/hosts`와 `/etc/resolver`는 남고 `lo0` alias만 지워지므로, 브라우저 alias 이름은 해석되지만 연결은 시간 초과로 실패한다. 그래서 VS Code가 시작되면 control-plane owner 창이 사용자의 클릭을 기다리지 않고 이 복구를 시작한다. owner 창은 `lo0`를 새로 조회하고 `/etc/hosts`, `/etc/resolver`, dev TLS 인증서를 다시 읽어, 이전 관리자 승인으로 만든 root 소유 상태가 사라졌으면 관리자 승인 창을 바로 연다. 이 자동 승인 요청은 다음 조건을 모두 지켜야 한다.

- 이전 승인으로 만든 파일(Port Manager가 소유한 hosts 블록, `.pm` resolver, dev TLS 인증서) 가운데 하나라도 남아 있는 Mac에서만 연다. 설정을 한 번도 마치지 않은 Mac에는 승인 창을 열지 않고 설치 알림만 보여 준다.
- 같은 부팅에서 같은 불일치 때문에 이미 승인 창을 열었다면 다시 열지 않는다. 시도 기록은 승인 창을 열기 전에 저장하므로, 승인 창이 떠 있는 동안 VS Code 창을 다시 로드해도 두 번째 승인 창이 열리지 않는다.
- `lo0` 조회에 실패하면 alias가 없다고 판단하지 않는다.
- 사용자가 승인 창을 취소하거나 응답하지 않으면 다시 묻지 않고, **Repair Local DNS** 작업이 붙은 경고를 보여 준다.
- owner 시작 작업과 그 작업을 기다리는 명령은 승인 창 때문에 멈추면 안 된다.

DNS/TLS 설치 알림은 실패 전에 영구적으로 억제 상태를 기록하면 안 된다. 설치 실패는
실제 오류와 재시도 작업을 보여주고, 사용자가 알림을 명시적으로 닫은 경우에만 같은
상태의 알림을 억제한다. Diagnostics는 인증서 파일 존재 여부와 별도로 실제 macOS
Keychain trust 상태를 표시해야 한다.

설치 알림을 띄울지는 control-plane owner 창에서만, 시작 복구가 끝난 뒤에 판단한다. 판단에는 새로 읽은 `lo0` 조회 결과와 확정된 Keychain 신뢰 상태만 사용한다. 비어 있는 캐시나 확인 중인 신뢰 상태를 누락으로 읽으면 정상인 Mac에서도 시작할 때마다 설치 알림이 뜨기 때문이다. 알림 문구는 실제로 어긋난 계층을 밝힌다. 재부팅으로 사라진 loopback alias, hosts나 resolver 누락, TLS 문제를 서로 다른 문구로 알린다.

`localhost`/`127.0.0.1` 대상 Host Port Exposure도 같은 스니핑 리스너로 서빙한다. 개발 인증서의 SAN은 `localhost`와 `127.0.0.1`을 포함하므로 `https://localhost:<hostPort>`는 인증서로 종단되어 HTTP로 프록시되고, 평문 HTTP와 raw 프로토콜은 기존과 동일하게 동작한다. raw 네이티브 포워더만 쓰던 이전 구현에서는 브라우저의 TLS ClientHello가 평문 업스트림으로 그대로 전달되어 `ERR_SSL_PROTOCOL_ERROR`가 났고, Chrome의 HTTPS 자동 업그레이드 때문에 사용자가 `localhost:<port>`만 입력해도 이 경로를 밟았다. loopback이 아닌 호스트 주소의 exposure는 인증서가 그 이름을 커버하지 않으므로 raw 포워더를 유지한다.

호스트 로컬 고정 프로토콜 리다이렉트(pf `rdr`)의 타깃은 브라우저 alias가 아니라 네트워크별 **히든 redirect 대역 alias(`127.144~175`)**다. macOS pf는 `rdr` 타깃 좌표로 향하는 모든 연결의 응답 패킷을 역변환하므로, 사용자가 직접 접속하는 리스너 좌표를 rdr 타깃으로 쓰면 그 좌표로의 직접 접속이 SYN_RCVD 상태로 영구히 멈춘다. 따라서 직접 접속 좌표(브라우저 alias)와 NAT 타깃 좌표(히든 alias)를 분리하고, 리다이렉트되는 각 고정 포트마다 히든 alias 위에 스니핑 리스너를 바인드한다. 히든 alias는 관리자 설치 스크립트가 생성하며, 재부팅 후에는 비대화식 alias 셋업이 best-effort로 복구한다.

#### Terminal Discovery

VS Code 통합 터미널만이 아니라 macOS Terminal/iTerm2, Linux terminal emulator, Windows Terminal, PowerShell, cmd, WSL 터미널의 shell/process tree를 조회하고, 이를 터미널 창/세션 단위로 그룹화해 사용자가 연결할 대상을 선택할 수 있게 하는 기능이다. 플랫폼이 window/tab title을 제공하면 그 title을 기본 표시명으로 사용한다.

### 0.3 기능 요구사항

- 사용자는 worktree를 연 뒤 `Initialize This Worktree` 한 작업으로 기본 Logical
  Network, 현재 VS Code 창 attach, `pm` 셸 통합, 브라우저 DNS/TLS 설정과 검증을
  완료할 수 있어야 한다.
- 사용자는 기존 worktree에서 `Create Isolated Worktree` 한 작업으로 새 Git
  worktree, 전용 Logical Network, 자동 발견 Compose project copy, 새 VS Code 창
  attach를 완료할 수 있어야 한다. source worktree 내부의 Compose bind path는 target
  worktree로 재지정되어야 한다.
- 한 worktree에 여러 Logical Network를 추가하는 고급 흐름은 계속 지원해야 한다.
- 사용자는 Logical Network 행에서 해당 네트워크 attach 스크립트가 자동 적용된 새
  VS Code 통합 터미널을 즉시 열 수 있어야 한다. 이 동작은 현재 창의 기본 네트워크
  바인딩을 바꾸지 않아야 한다.
- 확장은 OS 전체 터미널 후보를 best-effort로 탐색하고 터미널 창/세션 단위로 그룹화해야 한다.
  - macOS/Linux: shell process, tty, process group, parent-child tree, terminal app process를 조합해 표시한다.
  - Windows: Windows Terminal, conhost, PowerShell, cmd, WSL 관련 process tree를 조합해 표시한다.
  - 권한 제한으로 전체 정보를 얻지 못하면 식별 가능한 범위만 표시하고 제한 사유를 남긴다.
- 사용자는 새 Logical Network를 만들고 이름을 지정할 수 있어야 한다.
- 사용자는 탐색된 터미널 창/세션을 선택해 Logical Network에 attach할 수 있어야 한다.
- attach 이후 해당 터미널에서 실행되는 개발 서버는 같은 Logical Network 안에서 동작해야 하며, 명시적인 Host Port Exposure가 없는 한 호스트 머신의 동일 포트를 애플리케이션 서버로 점유하지 않아야 한다. 단, Logical Port Gateway는 그 논리 포트를 `127.0.0.1`에서 라우팅 mux로 점유할 수 있다. 이 리스너는 애플리케이션 서버가 아니라 소스 프로세스별로 각 네트워크 백엔드로 포워딩하는 게이트웨이이며, 식별되지 않은 클라이언트는 network-less passthrough owner로만 보내거나 거부한다.
- 같은 내부 포트 조합을 사용하는 여러 앱이 서로 다른 Logical Network에서 동시에 실행될 수 있어야 한다.
- 사용자는 호스트 노출 포트를 직접 설정해야 한다.
  - 예: `localhost:3004 -> A network:3004`
  - 예: `localhost:3005 -> B network:3004`
- 노출 포트가 충돌하면 실행 뒤가 아니라 exposure 생성 단계에서 실패해야 한다.
- MySQL, PostgreSQL, SSH처럼 포트 번호가 프로토콜 계약인 서버도 Logical Network 내부에서는 원래 포트를 그대로 쓸 수 있어야 한다.
- 기존 레거시 라우팅 UI는 기본 사이드바와 Command Palette에서 숨긴다.
- 기존 레거시 코드와 설정은 제거하지 않고 deprecated 상태로 유지한다.

### 0.4 중요한 제약

두 개의 일반 호스트 프로세스가 같은 네트워크 namespace 없이 동시에 `127.0.0.1:3004`에 bind하는 것은 OS TCP/IP 모델상 불가능하다. 따라서 A/B 앱이 각각 내부 `3004/8004`를 그대로 쓰려면 다음 중 하나가 필요하다.

- 프로세스를 실제 별도 network namespace 또는 VM/container 안에서 실행한다.
- 프로세스의 socket API를 안정적으로 후킹해 per-network bind/connect 의미를 제공한다.
- 모든 서버와 클라이언트 트래픽을 제어 가능한 proxy/runtime을 통해 강제한다.

macOS와 Windows는 Linux network namespace와 같은 per-process 네트워크 격리를 기본 사용자 권한으로 제공하지 않으므로, 동일한 UX를 제공하려면 런타임별 adapter가 필요하다. 이 제약 때문에 새 구현은 `NetworkRuntimeAdapter` 인터페이스를 먼저 만들고, 실제 격리 구현은 adapter별 능력과 제한을 명시적으로 표시한다.

### 0.5 레거시 기능 상태

macOS 기본 실행은 기존 호스트 셸에 Native Socket Hook을 주입하는 협조적 라우팅이다.
`pm`과 terminal attach는 셸을 교체하지 않으며, 기존 메뉴·제목·사용자 profile과
Docker 소켓 접근을 유지한다. XDG 저장소·캐시·상태 및 TMPDIR을 임의로 변경하지 않는다.
같은 폴더를 여러 논리 네트워크에서 실행할 때 소스와 기존 `node_modules`·`.venv`는
공유한다. 네트워크 전환만으로 의존성 저장소·설치 호환성 설정을 바꾸거나 모듈을
재설치하지 않는다. 의존성을 실제로 변경한 경우의 설치 동작은 원래 패키지 관리자에 맡긴다.
runtime resolver는 가상환경의 실행 파일 symlink 경로를 유지하고, 모듈·런타임 디렉터리는
파일 미러 대상으로 취급하지 않는다. 이전 버전이 강제로 지정한 PM terminal profile은
저장된 사용자 값으로 복구한다. 별도의 보호 실행 모드나 설정을 기본 기능에 추가하지 않는다.
기본 native daemon도 협조적 훅·환경 및 실제 listener 주소로 실행 중인 서버의 라우트를
복구한다. 보호 셸의 controller-only 식별 옵션을 기본 daemon에 적용해 호스트 서버를
라우팅에서 제외하지 않는다. UI 명령은 유효한 control owner lease를 확보하면 필요한
작업을 바로 수행하며, 관계없는 Docker·Compose 초기화 완료를 기다리지 않는다.

로컬 네트워크 설정은 `.portmanager/namespaces/<네트워크 이름>/`에 저장한다.
한글·공백을 유지하고 경로 예약 문자만 escape하며, 중복·파일시스템 동치 이름은
`이름 (2)` 같은 숫자 접미사로 구분한다. `environment.env`와 `files/`를 같은 폴더에
두어 사람이 폴더명으로 자기 설정을 찾을 수 있어야 한다. 기존 hex ID 폴더와 이름
변경은 설정을 보존하며 이동한다. 내부 ID는 라우팅·인증 및 private 소유권 표식에만
사용한다. 보호 시제품은 소유권·이름·이동 표식과 namespace 루트 변경을 workload에
허용하지 않으며, 환경 파일·상태 파일의 정상 쓰기는 유지한다.

네트워크 컨텍스트 메뉴와 Command Palette에서 environment.env, files/.env,
소유한 설정 폴더를 열 수 있어야 한다. 중복 네트워크 이름은 ID로 구별하고 복수 로컬
워크스페이스는 사용자가 선택한다. 옛 env/files 설정은 원본을 보존하되 attach 시
비활성 경로와 실제 편집 경로를 안내하고, 이전 알림 뒤 옛 파일이 변경되면 다시 알린다.
옛 값을 활성 자격증명에 자동 덮어쓰지 않는다. 훅 이전 launcher가 읽는 dotenv 값은
네트워크 environment.env 오버레이를 사용하도록 실제 우선순위와 한계를 안내한다.

#### 비활성 커널 보호 셸 시제품

아래 kernel launcher·broker·보호 profile은 내부 시제품과 테스트에만 남아 있다.
기본 `pm`, VS Code terminal profile, terminal attach에는 연결하지 않는다.
시제품의 실행 조건은 호스트 파일·언어 런타임과 공유 소스 쓰기를 유지하면서,
다른 네트워크의 비공개 상태·소켓·제어 권한 접근을 제한하는 것이다.

현재 native hook은 협조적인 라우팅이며 그 자체가 강제 보안 경계는 아니다. macOS의
보호 terminal 시제품은 커널 정책과 network ID가 고정된 broker를 별도 SDK
fixture에 연결한다. 이 경로의 검증에서는 직접 TCP, 타 네트워크 파일·Unix socket, 다른 PID의
신호와 환경 조회를 차단하고 승인된 broker FD 및 호스트 Node·Python 실행을 허용했다.
기존에 실행 중인 셸과 협조적 hook만 사용하는 경로는 이 커널 경계를 상속하지 않는다. 숫자 `127.x` 주소별 Seatbelt
규칙이 지원되지 않으므로 TCP는 네트워크 ID가 고정된 broker에서 중계해야 한다.

시제품의 native launcher는 보호된 profile을 읽고 상속 FD·기존 권한 환경을 정리한
뒤, 실제 커널 거절과 broker transport를 확인한다. 표준 IO만 명시적으로 상속하는
SETEXEC로 같은 PID를 유지하며, private socketpair의 record와 exec EOF로 시작을 확인한다.
실제 PTY에서는 해당 terminal device만 허용하고 자기·자식 신호와 자기 scheduling만
허용한다. 호스트 zsh·Node·Python, 다른 TTY 거절과 종료 신호를 무시하는 자식 회수를
합성 테스트로 확인했다. controller 옵션을 쌍으로 지정하면 정책 확인 뒤 실제 fork
PID·birth를 데몬에 등록하고 동일 tuple의 승인 후에만 private ACK로 exec를 허용한다.
잘못된 응답·거절·기한·취소에는 실행하지 않는다. `MacosNetworkRuntime`이 SDK terminal과
외부 CLI의 실행·교체·해제를 같은 owner와 자원 예산으로 관리하며 native package에
launcher와 broker를 포함한다. 시작 확인은 parent 전용 `--ready-file`의 소유권·PID/birth를
검증하고, stdout의 ready 문구나 입력 명령의 echo는 실행 증거로 쓰지 않는다.
namespace 미러의 nofollow 탐색에는 공통 부모의 directory 읽기만
허용하고 기존 부모에 불필요한 mkdir를 시도하지 않는다. 타 namespace 파일과 키는 계속
거절한다.

보호 터미널은 여러 확장 세대의 PATH를 상속해도 현재 runtime shim만 사용하며,
다른 PM shim의 stamp metadata를 확인해 보호된 호스트 래퍼를 건너뛴다. 의존성
설치도 고정 broker 연결 훅을 유지한다. 사용자 cache/data/state/temp 환경과
호스트 HOME 및 설정 읽기는 유지한다.
공개 OS build 정보와 macOS trustd 인증서 검증을 허용해 일반 host runtime의
초기화 및 HTTPS 설치를 지원한다. 다른 namespace·controller 키·raw IP 거절은 유지한다.

종료 시에는 private ownership·completion record와 실제 자식 회수를 확인한 뒤
예약을 반환한다. 정상 종료와 supervisor 강제 종료 후 회수는 별도로 검증한다.
강제 종료 직후 같은 TTY 번호가 다시 배정되는 조건은 아직 확인되지 않았으므로
그 조건까지 격리가 보장된다고 표시하지 않는다. 공유 소스의 쓰기와 기존 호스트
런타임을 유지하는 조건 역시 완전한 악성 코드 sandbox 보장으로 확대하지 않는다.

agent 소스의 RPC 권한은 별도로 분리한다. controller 키는 workload 환경에 넣지 않으며
보호된 `.portmanager/security/agent-control/`에 저장한다. 네트워크 키는 stable ID별로
구분하고 `authorizationNetworkId`·실제 kernel peer PID·프로세스 생성 시각에 묶는다.

| 요청자 | 허용 범위 |
| --- | --- |
| 익명 | `daemonStatus` readiness만, snapshot 구독 불가 |
| controller 키 | 관리 RPC, 전체 snapshot, respawn, 종료 |
| 네트워크 키 | 자기 network의 할당/해제, 자기 PID가 실제 소유한 TCP endpoint의 등록, 자기 PID의 control channel |

권한 검사는 scan·snapshot 구독보다 먼저 실행하고 지연된 요청도 다시 확인한다. 다른
네트워크의 allocation은 route release로도 지울 수 없어야 한다. 살아 있는 PID의 scope는
변경하지 않으며 PID 생성 시각으로 재사용을 구분한다. 등록 표는 최대 8,192개로 제한하고
새 PID 등록 시 종료된 정체성을 회수한다. 생성된 셸 스크립트에는 key 경로만 남기고 key
값은 기록하지 않는다. Node fallback은 실제 peer PID를 확인할 수 없으므로 workload RPC를
거부한다. 강제 격리 연결은 `controllerAuthorizationVersion: 1`과
`authenticatesNetworkPeers: true`를 확인해야 한다. 이 RPC 인증만으로 파일·직접 syscall·
proxy 귀속 경계를 완성했다고 표시하지 않는다.

`registerProcessScope`·`resolveProcessScope`는 controller 전용이다. 현재 PID/birth와
controller-origin root·OS 조상을 확인하고 위조 env보다 우선하는 불변 scope를 제공한다.
일반 workload token으로 만든 peer scope는 subtree root가 아니다. 관측된 자손은
reparent 뒤에도 birth를 확인하고, controller route 등록도 scope의 networkId와 같아야
한다. native의 `authenticatesProcessScopes: true`를 확인하며 Node fallback은 이 RPC를
거절한다. scope 승인은 `--trusted-tools` daemon에서만 허용하며 `trustedQueryTools: true`
를 보고한다. 조회 child는 시스템 PATH와 최소 환경만 사용해 공유 프로젝트의 lsof/ps나
startup/preload가 daemon 권한으로 실행되지 않게 한다. workload runtime/PATH는 유지한다.
native route 복구는 controller scope와 실제 listener port를 사용하고 미등록 PID의 env를
추측하지 않는다. proxy 귀속은 현재 OS identity와 controller scope를 env·기존 cache·
PID-only tracker보다 먼저 조회하고, 실패·tuple 불일치는 기존 힌트로 대체하지 않는다.
고정 broker는 endpoint 게시 전 자신의 PID/birth를 등록하고 각 TCP 요청 전에 자신과
실제 peer의 동일 tuple 승인을 다시 요구한다. supervisor는 소유한 idle 자식을 주기적으로
재등록한다. 합성 커널 실행에서 관측 전 orphan과 데몬 교체 후 두 복구 경로를 확인했다.
controller 대기는 단일 nonblocking FD·고정 frame·절대 기한 안에서 처리하고, 취소·종료
시 회수한다. 시제품의 terminal attach와 공유 helper/자원 한도에 연결한
검증을 완료했다. 후보 단계의 합성 결과와 제품 검증 결과는 별도로 기록한다.

launcher의 `--ready-file`은 controller와 함께 쓰며, 보호된 session 폴더에 supervisor와
child의 PID/birth/network tuple을 정책 승인·exec 성공 뒤 원자 게시한다. writer FD는
앱에 전달하지 않고 종료 시 자기 inode만 삭제한다. 제품의 TS 소비자는 독립적인
PID/birth 대조 후 준비 완료를 승인한다. broker의 `--routes`는 고정 network의 보호된 JSONL
snapshot(64 KiB·512 port)에서 승인된 Host Access·Compose 목적지를 local connect에만
적용한다. 직접 다른 realm으로 요청하거나 설정된 snapshot이 잘못되면 우회하지 않는다.

launcher의 종료 계약은 `--lifecycle-version`의 `1`로 확인한다. private ready를 요청한
실행은 exec ACK 전에 `<ready>.owner`에 PID/birth/network와 실행 표식의 경로·inode를
기록한다. root나 supervisor PID의 소멸만으로 회수 완료를 판단하지 않는다. kernel
permission과 PID 세대를 확인한 모든 소속 프로세스가 사라지고 두 번의 census가 안정된
뒤에만 같은 owner tuple에 `cleaned: true`를 추가한 `<ready>.cleaned`를 게시한다.
완료 기록을 게시할 수 없으면 supervisor는 소유권을 유지한다.

VS Code profile/PTY 전달은 아직 PID가 없는 controller 소유 단계로 구분하며 최대
60초 동안 같은 예약을 유지한다. 실제 PTY PID/birth를 확인한 뒤 네이티브 readiness는
기존 10초 기한으로 검증한다. 반복 handoff나 PID 확인은 기한을 연장하지 않는다.
취소·만료에도 동일한 자손 회수 증명이 필요하고, 포트·파일 권한이나 공통 예산을
완화하지 않는다. 다른 terminal control 경로의 준비 기한은 그대로 유지한다.

시제품의 외부 `pm <name>` 연결은 원래 셸을 유지한 자식 client에서 수행한다. 준비 응답이
30초 안에 오지 않거나 controller가 연결을 끊으면 오류를 표시하고 원래 프롬프트로
복귀한다. 보호된 셸은 자기 namespace에서 bootstrap하고 전역 PM profile을 다시
읽지 않는다. namespace bootstrap이 `Port Manager: <network>` 제목과 `pm` 명령을
복구한다. `current/status/version/doctor/routes/help`는 자기 scope의 bootstrap·승인된
route snapshot으로 동작하며, route 변경은 진단 snapshot에도 반영한다.
`pm`의 네트워크 선택·유지보수 메뉴는 현재 셸을 유지한 채 신뢰된 호스트 client의
기존 번호 목록 또는 VS Code profile의 Quick Pick에서 처리한다. workload의 표식은
메뉴를 열도록 요청할 뿐이며 내용에 있는 네트워크·명령·경로·PID는 실행하지 않는다.
키보드/Quick Pick으로 사용자가 선택한 scope만 private controller가 새 정책으로
준비한다. 취소와 준비 실패는 현재 셸을 보존하며, `pm detach`/`exit`는 셸을 종료한다.
workload는 controller 키나 전환 RPC를 상속하지 않는다.
실제 TTY의 메뉴 입력은 기존 supervisor의 foreground handoff version 1로 처리한다.
호스트 client가 SIGUSR1/SIGUSR2를 보내면 supervisor가 기존 부모/보호 셸의 process
group으로 전환하고 private readiness 옆에 원자적 acknowledgement를 게시한다.
workload는 이 supervisor를 signal하거나 acknowledgement를 읽고 쓰지 못한다.
메뉴 대기 동안만 shell job control을 잠시 내려 sleep이 foreground를 다시 가져가지
않게 하며, 취소·완료 후 원래 값을 복구한다. 추가 native helper나 scope 권한을
예약·상속하지 않는다.

보호 셸 시작은 승인된 Host Access·Compose 목적지를 broker snapshot으로 직접 전달하며,
레거시 Compose override/TSV의 강제 복구나 전체 Docker 조회 완료를 기다리지 않는다.
`Start Daemon`은 어떤 창에서든 singleton client를 통해 시작·재연결하고 owner의 전체
복구 작업과 독립적으로 응답한다. 데몬 재시작·종료에는 기존 owner 확인을 유지한다.

감독자의 갑작스러운 종료에는 `--recover-owner <ready>.owner`가 private 파일 정체성과
감독자의 실제 종료를 검증하고 같은 kernel census·audit-token 신호로 잔여 자손을
회수한다. 성공은 matching 완료 기록과 exit 0으로 확인하며 실패·timeout에는 lease,
표식과 profile을 유지한다. v1에서 owner 없이 exec ACK 전 부모가 죽었다면 앱은 실행되지
않았지만, private ready가 있다면 계약 위반으로 처리한다. TS 소비자와 실제 terminal
닫기·SDK 종료 경로는 matching 완료 기록과 실제 자손 소멸을 확인한 뒤 예약을 반환한다.
설치된 VSIX 검증에서 일반 SDK 닫기와 supervisor 강제 종료 후 orphan 회수를 각각 확인했다.

비활성 시제품의 회귀 검증에서는 다음 조건을 계속 확인한다.

- 전용 broker가 kernel peer PID와 불변 네트워크 ID를 사용하고 관리 RPC를 거부할 것
- route 복구와 proxy 귀속이 위조 가능한 환경값 대신 인증된 프로세스 scope를 사용할 것
- 시작 시 기존 FD를 정리하고 helper·대기 작업·전달 FD의 소유자, 기한, 한도, 취소와 종료를 관리할 것
- 새 터미널이 실제 정책 적용 확인 이후에만 연결 성공을 표시할 것
- 네트워크 전환·해제는 기존 정책을 느슨하게 하지 않는 새 터미널 흐름으로 처리할 것
- 호스트 런타임, localhost 서버·클라이언트, DNS, 허용된 host access와 공유 소스 쓰기를 실제 attach에서 확인할 것
- 커널 정책 적용 실패나 지원되지 않는 호출이 협조적인 hook 모드로 조용히 fallback하지 않을 것

아래 1장 이후의 `logical port routing`, `managed process`, `native hook`, `rerun routed` 스펙은 현재 구현된 레거시 기능을 설명한다. 새 제품 방향에서는 이 기능들을 기본 사용자 흐름에서 숨기고, 향후 다음 중 하나로 정리한다.

- Logical Network runtime adapter 내부 구현으로 흡수
- 호환성 모드로 유지하되 설정에서만 접근
- 새 아키텍처가 안정화된 뒤 제거

### 0.6 라우팅 control-plane 후속 과제

Native Socket Hook 기반 Logical Network는 hook의 `bind/connect` 이벤트를 1차 진실로 다뤄야 한다. OS listener scan은 UI 표시와 오래된 route 청소를 위한 background 보조 정보이며, 등록 직후의 route 생성/유지 판단을 뒤집는 critical path가 되어서는 안 된다.

후속 과제:

- 2단계: `native/daemon`에 Rust 기반 daemon을 추가한다. 기존 NDJSON 프로토콜의 `allocateRoute`, `registerExistingProcess`, `releaseRouteAllocation`, `listSnapshot`을 우선 호환하고, route table atomic write와 TTL cleanup을 저수준 daemon에서 담당한다.
- 3단계: VS Code extension의 daemon launcher는 Rust binary를 우선 실행하고, binary가 없거나 플랫폼이 미지원이면 현재 TypeScript daemon으로 fallback한다.
- 4단계: Rust daemon이 충분히 안정화되면 TypeScript daemon은 개발용 또는 호환성 fallback으로 축소하고, routing control-plane의 기본 구현은 저수준 daemon으로 전환한다.

## 1. 개요

Port Manager는 VS Code 확장으로, 개발 중 실행되는 응용프로그램의 요청 포트를 논리 포트로 관리하고 실제 OS bind 포트는 별도의 사용 가능 포트로 라우팅하며, 라우팅된 프로세스를 사이드 패널 GUI에서 관리하는 도구이다.

예를 들어 백엔드가 논리 포트 `8000`, 프론트엔드가 논리 포트 `3000`을 사용하도록 만들어져 있어도, Port Manager는 실제 bind 포트를 `58000`, `53000` 같은 가상 범위 포트로 배정할 수 있다. 이때 `8000 -> 58000`, `3000 -> 53000` 라우팅 테이블을 만들고, 사용자는 사이드 패널에서 논리 요청 포트와 실제 포트의 매핑을 확인하고 프로세스를 제어할 수 있다.

## 2. 목표

- 중복 포트 사용으로 인한 개발 서버 실행 실패를 줄인다.
- 응용프로그램이 요청한 논리 포트와 실제 사용 포트의 매핑을 관리한다.
- VS Code 사이드 패널에서 라우팅된 프로세스를 확인, 종료, 재시작, 포트 복사, 브라우저 열기 등의 작업을 수행한다.
- 포트 충돌 처리 정책을 설정으로 제어할 수 있게 한다.

## 3. 비목표

- 모든 운영체제에서 임의의 외부 프로세스의 소켓 바인딩을 완전히 투명하게 가로채는 것은 MVP 범위에 포함하지 않는다.
- 시스템 전체 포트 포워딩, 방화벽 규칙 변경, 커널 수준 네트워크 후킹은 기본 기능에 포함하지 않는다.
- Docker, Kubernetes, WSL, 원격 SSH 환경의 포트 매핑 자동 변경은 별도 확장 범위로 둔다.

## 4. 핵심 개념

### 4.1 요청 포트

응용프로그램 또는 사용자가 원래 사용하려고 한 포트이다.

예: `3000`

### 4.2 실제 포트

Port Manager가 응용프로그램에 실제로 bind하도록 할당한 사용 가능한 포트이다.

예: `53000`

### 4.3 라우팅

이 스펙에서 라우팅은 다음 의미로 사용한다.

- MVP: 프로세스 실행 전에 사용 가능한 실제 포트를 찾아 환경 변수, CLI 인자, task/debug 설정 등을 통해 실제 포트로 실행되도록 조정한다. 기본 모드는 논리 요청 포트를 점유하지 않고 해시 기반 가상 포트 범위에서 실제 포트를 고르는 방식이다.
- 고급 모드: 플랫폼별 네이티브 어댑터를 사용해 프로세스가 요청 포트를 사용하는 것처럼 보이게 하거나, 프록시/포워딩 계층을 구성한다.

### 4.4 논리 라우팅 테이블

Port Manager agent가 관리하는 `논리 포트 -> 실제 포트` 관계이다.

예:

```txt
8000 -> 58000
3000 -> 53000
```

응용프로그램 간 통신에서 논리적으로 `8000 -> 3000` 관계가 필요하면, Port Manager가 제공하는 테이블을 기준으로 실제 통신 대상은 `58000 -> 53000` 관계로 해석된다. MVP는 이 테이블을 agent snapshot과 프로세스 환경 변수로 제공하며, 임의 코드의 네트워크 호출을 투명하게 바꾸는 것은 프록시 또는 런타임 주입 계층의 확장 범위로 둔다.

## 5. 사용자 시나리오

### 5.1 논리 포트 라우팅

1. 사용자가 VS Code에서 개발 서버를 실행한다.
2. 해당 서버는 `3000` 포트를 요청한다.
3. Port Manager가 `3000`을 논리 포트로 유지하고 해시 기반 가상 포트 범위에서 실제 포트를 선택한다.
4. 프로세스는 실제 포트 `53000` 같은 포트로 실행된다.
5. 사이드 패널과 agent snapshot에는 `3000 -> 53000` 매핑이 표시된다.
6. `3000` 자체는 Port Manager가 실행한 프로세스에 의해 점유되지 않는다.

### 5.2 GUI 관리

1. 사용자가 VS Code Activity Bar에서 Port Manager 뷰를 연다.
2. 사이드 패널은 `Daemon`, `Routing Table`, `Managed Processes`, `OS Listening Ports` 아코디언 섹션으로 나뉜다.
3. 사용자는 daemon PID, 상태, 전체 listener 수, route 수, route table 파일 경로를 확인한다.
4. 사용자는 라우팅 테이블에서 논리 포트와 실제 포트의 관계를 확인한다.
5. 관리형 프로세스 항목에서 프로세스 이름, PID, 요청 포트, 실제 포트, 상태, 시작 시간을 확인한다.
6. 목록 행 클릭은 항목 선택만 수행하며 브라우저를 열지 않는다.
7. 사용자는 다음 동작을 명시적으로 수행할 수 있다.
   - 브라우저에서 열기
   - 실제 포트 URL 복사
   - 프로세스 종료
   - 동일 설정으로 재시작
   - 매핑 제거

중지된 프로세스는 재시작 또는 제거 대상으로만 남기고, 이전 요청 포트와 실제 포트 매핑을 활성 라우팅처럼 표시하지 않는다.

### 5.3 수동 등록

1. 사용자가 이미 실행 중인 프로세스를 사이드 패널에서 등록한다.
2. Port Manager가 해당 PID와 포트를 조회한다.
3. 사용자는 해당 프로세스를 관리 목록에 추가할 수 있다.

수동 등록된 외부 프로세스는 포트 충돌 전에 라우팅할 수 없으므로, 상태 조회와 종료 같은 관리 기능을 우선 제공한다.

### 5.4 터미널 bind 전 논리 할당

1. daemon이 실행된 뒤 사용자가 VS Code 새 터미널 또는 shell hook이 설치된 외부 터미널에서 개발 프로세스를 실행한다.
2. 프로세스가 고정 프로토콜 제외 목록에 없는 포트로 `bind()`를 호출한다.
3. native hook이 OS bind 호출 전에 daemon에 short-lived route allocation을 요청한다.
4. daemon은 논리 요청 포트와 실제 가용 포트를 결정하고 라우팅 테이블에 pending route를 기록한다.
5. native hook은 실제 포트로 bind를 수행하고, 성공하면 해당 프로세스를 hooked row로 등록한다.
6. 사이드 패널에는 요청 포트와 실제 포트 매핑이 표시된다.

이미 열려 있어 hook 환경을 상속받지 못한 터미널이나 native hook을 사용할 수 없는 플랫폼에서는 기존 listen 실패 감지와 `Rerun Routed` 재실행 제안을 fallback으로 제공한다. 이 fallback은 첫 번째 bind 실패를 사전에 막는 기능이 아니다.

## 6. 기능 요구사항

### 6.1 포트 점유 감지

- 확장은 지정된 포트가 이미 사용 중인지 확인할 수 있어야 한다.
- 포트 점유 프로세스의 PID, 프로세스명, 명령어를 가능한 범위에서 조회해야 한다.
- daemon은 OS 전체 listening TCP 포트를 주기적으로 감시하고 사이드 패널에 자동 반영해야 한다.
- 확장은 선호 포트 목록을 백그라운드에서 감시하고, 외부 프로세스가 점유한 포트를 사이드 패널에 표시해야 한다.
- 확장은 OS 사용자 단위의 단일 local agent와 통신하고, 여러 VS Code 창은 동일한 agent snapshot을 공유해야 한다.
- agent는 전체 listening TCP 포트를 감시하고, 관리형 프로세스의 논리 요청 포트와 실제 라우팅 포트 매핑을 함께 제공해야 한다.
- agent는 실행 중인 관리형 프로세스의 논리 라우팅 테이블을 snapshot과 프로세스 환경 변수로 제공해야 한다.
- daemon 시작/상태 확인/종료 기능은 Command Palette뿐 아니라 사이드 패널 UI에서도 접근 가능해야 한다.
- VS Code 통합 터미널에서 새로 실행되는 프로세스는 native hook 환경을 상속받아, 고정 프로토콜 포트가 아닌 `bind()` 요청을 OS 호출 전에 daemon 논리 라우팅으로 할당받아야 한다.
- 외부 OS 터미널에서 실행되는 프로세스는 shell hook을 통해 `bind/connect/getsockname`이 가로채져 daemon의 논리 라우팅 테이블과 동기화되어야 한다.
- native hook이 적용되지 않은 VS Code 터미널 명령이 `--port`, `-p`, `PORT=`, `host:port`, `runserver host:port`처럼 명시적 포트를 포함하면 확장은 daemon 경유 재실행을 제안할 수 있어야 한다.
- 확장은 VS Code shell integration이 제공하는 터미널 출력에서 listen/bind 실패 메시지를 감지하고 라우팅 재실행을 fallback으로 제안해야 한다.
- 확장은 외부 터미널 hook을 쉽게 사용할 수 있도록 `Port Manager: Install Shell Hook` 명령으로 OS별 native hook 주입 스크립트를 설치할 수 있어야 한다.
- daemon은 native hook을 위해 short-lived route allocation을 제공하고, `bind()` 성공 후 hook이 해당 프로세스를 등록할 수 있어야 한다.
- 새 daemon 세대가 시작되면 이전 세대가 남긴 global route table, network-scoped route table,
  per-port route entry를 현재 in-memory route snapshot 기준으로 점진적으로 정리해야 한다.
  이전 daemon PID가 확인되면 새 세대 연결 전에 cooperative shutdown/SIGTERM 수렴을 시도해야 한다.
- native hook은 SSH, MySQL, PostgreSQL처럼 포트 번호 자체가 프로토콜 계약인 고정 포트는 기본적으로 재매핑하지 않아야 하며, 제외 목록은 설정으로 변경할 수 있어야 한다.
- 플랫폼별 조회 방식을 지원해야 한다.
  - macOS/Linux: `lsof`, `netstat`, `ss` 중 사용 가능한 명령
  - Windows: `netstat`, PowerShell, `Get-NetTCPConnection`

### 6.2 실제 포트 탐색

- 기본 정책은 해시 기반 라우팅이다.
  - 요청 포트와 route scope를 해시해 가상 포트 범위 안의 실제 포트를 고른다.
  - 실제 포트가 사용 중이면 같은 가상 범위 안에서 선형 탐색한다.
  - 요청 포트는 실제 bind 포트로 사용하지 않는다.
- native hook의 high-port 라우팅은 실제 5만번대 포트를 `127.0.0.1`에 bind하지 않고,
  logical network별 actual loopback IP에 bind한다. 따라서 디버거와 런타임이 직접 여는
  `127.0.0.1:5xxxx` 포트는 Port Manager의 actual-port pool과 충돌하지 않아야 한다.
- `loopbackAddressRoutingMode`가 `loopback`이면 native hook은 high-port 할당보다 먼저
  logical network 전용 loopback IP에 요청 포트 그대로 bind한다.
- 호환 정책인 `nearest`에서는 요청 포트가 사용 중이면 설정된 범위 안에서 가장 가까운 사용 가능 포트를 찾는다.
- `nearest`의 기본 탐색 정책은 증가 방향이다.
  - `3000` 사용 중이면 `3001`, `3002`, `3003` 순서로 탐색
- 설정으로 라우팅 모드, 탐색 범위, 방향, 가상 포트 범위를 변경할 수 있어야 한다.

기본값:

```json
{
  "portManager.scanRange": 20,
  "portManager.scanDirection": "up",
  "portManager.routingMode": "hashed",
  "portManager.loopbackAddressRoutingMode": "high-port",
  "portManager.virtualPortRangeStart": 53000,
  "portManager.virtualPortRangeEnd": 59999
}
```

### 6.3 프로세스 실행 라우팅

- 확장은 사용자가 지정한 실행 명령을 감싸서 실행할 수 있어야 한다.
- 같은 요청 포트를 가진 관리형 프로세스가 여러 개 존재하는 것은 허용한다.
- 단, 실행 중인 실제 포트는 충돌하지 않아야 하며 agent는 실제 포트 기준으로 사용 가능한 포트를 선택한다.
- hashed 모드에서는 충돌이 없어도 요청 포트가 아니라 해시 기반 실제 포트로 실행한다.
- nearest 모드에서는 충돌이 없으면 요청 포트 그대로 실행한다.
- 충돌이 있으면 실제 포트를 할당하고 다음 방식 중 하나로 프로세스에 전달한다.
  - 환경 변수: `PORT=3001`
  - CLI 인자: `--port 3001`
  - package script 템플릿 치환: `${port}`
  - VS Code task/debug configuration 통합
- 확장은 실행 프로세스에 다음 환경 변수를 제공해야 한다.
  - `PORT_MANAGER_LOGICAL_PORT`
  - `PORT_MANAGER_ACTUAL_PORT`
  - `PORT_MANAGER_ROUTES`
  - `PORT_MANAGER_ROUTES_FILE`
- 터미널 실패 복구로 재실행하는 경우, 실패한 명령 안에 요청 포트 숫자가 있으면 `${port}` 템플릿으로 치환하고, 없으면 CLI 인자 방식으로 실제 포트를 전달한다.

### 6.4 프로세스 레지스트리

확장은 관리 중인 프로세스를 내부 레지스트리에 저장해야 한다.

필수 필드:

```ts
type ManagedProcess = {
  id: string;
  pid: number;
  name: string;
  command: string;
  cwd: string;
  requestedPort: number;
  actualPort: number;
  status: "starting" | "running" | "stopped" | "error";
  startedAt: string;
  stoppedAt?: string;
  url?: string;
  errorMessage?: string;
};
```

### 6.5 사이드 패널

VS Code Activity Bar에 `Port Manager` 뷰를 제공한다.

뷰는 다음 아코디언 섹션을 제공한다.

Daemon:

- 상태
- PID
- 전체 listener 수
- active route 수
- route table 파일 경로
- 마지막 갱신 시각

Routing Table:

- 논리 포트
- 실제 포트
- host
- owning process

Managed Processes:

- 프로세스 이름
- 상태
- PID
- 요청 포트
- 실제 포트
- URL
- 실행 시간

OS Listening Ports:

- local address
- port
- PID
- process name
- command

프로세스별 액션:

- Open in Browser: 실행 중인 프로세스에만 제공
- Copy URL: 실행 중인 프로세스에만 제공
- Stop: 실행 중이거나 시작 중인 관리형 프로세스에만 제공
- Restart: 실행 중, 중지, 오류 상태의 관리형 프로세스에 제공
- Remove: 모든 관리형 또는 감지된 항목에 제공

상단 액션:

- Refresh
- Add Process
- Stop All
- Open Settings

### 6.6 알림

- 포트 충돌이 감지되면 사용자에게 정보 알림을 표시한다.
- 예: `Port 3000 is busy. Routed app to 3001.`
- 터미널 출력에서 listen 실패가 감지되면 `Rerun Routed`와 `Show Ports` 선택지를 제공한다.
- 프로세스 실행 실패, 포트 탐색 실패, 권한 부족은 오류 알림으로 표시한다.

### 6.7 설정

확장은 다음 설정을 제공한다.

```json
{
  "portManager.enabled": true,
  "portManager.defaultHost": "localhost",
  "portManager.scanRange": 20,
  "portManager.scanDirection": "up",
  "portManager.routingMode": "hashed",
  "portManager.loopbackAddressRoutingMode": "high-port",
  "portManager.virtualPortRangeStart": 53000,
  "portManager.virtualPortRangeEnd": 59999,
  "portManager.preferredPorts": [3000, 3001, 5173, 8000, 8080],
  "portManager.fixedProtocolPorts": [22, 25, 53, 80, 110, 143, 389, 443, 465, 587, 993, 995, 1433, 1521, 1883, 3306, 33060, 4222, 5432, 5671, 5672, 6379, 8883, 9092, 9200, 9300, 11211, 15672, 27017, 50051],
  "portManager.autoOpenBrowser": false,
  "portManager.showConflictNotification": true,
  "portManager.watchPreferredPorts": true,
  "portManager.watchIntervalMs": 3000,
  "portManager.notifyOnDetectedConflict": true,
  "portManager.monitorAllListeningPorts": true,
  "portManager.detectTerminalListenFailures": false,
  "portManager.routeTerminalCommandsOnStart": false,
  "portManager.processKillSignal": "SIGTERM"
}
```

## 7. 명령

VS Code Command Palette에 다음 명령을 등록한다.

- `Port Manager: Start Daemon`
- `Port Manager: Daemon Status`
- `Port Manager: Start Managed Process`
- `Port Manager: Add Existing Process`
- `Port Manager: Refresh`
- `Port Manager: Stop Process`
- `Port Manager: Restart Process`
- `Port Manager: Stop All Processes`
- `Port Manager: Copy Routed URL`
- `Port Manager: Open Routed URL`

## 8. 아키텍처

### 8.1 Extension Host

확장 로직의 중심이다.

책임:

- 명령 등록
- 설정 로드
- 사이드 패널 provider 등록
- 프로세스 실행/종료 조정
- 상태 변경 이벤트 발행

### 8.2 Port Scanner

책임:

- 포트 사용 여부 확인
- 점유 프로세스 조회
- 해시 기반 가상 포트와 nearest 인접 포트 탐색

### 8.3 Process Launcher

책임:

- 사용자의 실행 명령 파싱
- 요청 포트 확인
- 라우팅 정책에 따른 실제 포트 할당
- 환경 변수 또는 CLI 인자로 실제 포트와 route table 전달
- child process lifecycle 관리

### 8.4 Process Registry

책임:

- 관리 중인 프로세스 상태 저장
- 프로세스 상태 변경 이벤트 제공
- VS Code workspace state에 최근 매핑 저장

### 8.5 Sidebar View

책임:

- 현재 레지스트리 상태 렌더링
- daemon 상태, 라우팅 테이블, 관리형 프로세스, OS listener를 아코디언 섹션으로 렌더링
- 사용자 액션을 VS Code command로 전달
- 수동 새로고침과 자동 상태 반영

## 9. 데이터 흐름

### 9.1 프로세스 실행

1. 사용자가 `Start Managed Process` 명령을 실행한다.
2. 확장이 실행 명령, 작업 디렉터리, 요청 포트를 입력받는다.
3. Port Router가 라우팅 모드에 따라 실제 포트를 선택한다.
4. Process Launcher가 실제 포트와 route table 환경 변수를 주입해 프로세스를 실행한다.
5. Process Registry가 논리 포트와 실제 포트 매핑을 저장한다.
6. Agent가 전체 OS listening port snapshot과 active route table을 갱신한다.
7. Sidebar View가 Daemon, Routing Table, Managed Processes, OS Listening Ports 섹션을 갱신한다.
8. 사용자가 실행 중인 실제 URL로 접근한다.

### 9.2 프로세스 종료

1. 사용자가 사이드 패널에서 Stop을 누른다.
2. Extension Host가 대상 PID를 찾는다.
3. Process Launcher가 설정된 종료 신호를 보낸다.
4. 상태가 `stopped`로 변경된다.
5. Sidebar View가 목록을 갱신한다.

## 10. 구현 단계

### Phase 1: 기본 확장 골격

- VS Code extension scaffold 구성
- Activity Bar 및 Sidebar View 등록
- Command Palette 명령 등록
- 기본 설정 스키마 작성

### Phase 2: 포트 탐색

- 포트 사용 여부 확인 API 구현
- 해시 기반 가상 포트 탐색과 nearest 인접 포트 탐색 구현
- 플랫폼별 점유 프로세스 조회 구현
- 단위 테스트 추가

### Phase 3: 관리형 프로세스 실행

- 실행 명령 입력 UI 구현
- 환경 변수/CLI 인자 기반 포트 전달 구현
- `PORT_MANAGER_ROUTES` 기반 논리 라우팅 테이블 전달 구현
- child process lifecycle 추적
- Process Registry 구현

### Phase 4: GUI 관리

- Daemon, Routing Table, Managed Processes, OS Listening Ports 아코디언 표시
- Stop, Restart, Copy URL, Open Browser 구현
- 상태 자동 갱신
- 오류 상태 표시
- 터미널 listen 실패 감지와 라우팅 재실행 프롬프트 구현

### Phase 5: 고급 라우팅

- OS 전체 투명 라우팅을 위한 프록시/SDK/런타임 주입/네이티브 오버레이 계층 설계
- task/debug configuration 통합
- 프로젝트별 실행 프로필 저장
- 프록시 또는 네이티브 어댑터 가능성 검토
- Docker/WSL/Remote 환경 지원 여부 검토

## 11. 제약 및 주의사항

- VS Code 확장만으로 임의의 외부 프로세스가 호출하는 `bind(3000)`을 운영체제 수준에서 투명하게 바꾸는 것은 불가능하거나 플랫폼별 네이티브 구현이 필요하다.
- MVP는 확장이 실행을 관리하는 프로세스에 대해 포트를 사전에 조정하는 방식으로 구현한다.
- MVP의 논리 라우팅 테이블은 프로세스 환경 변수와 agent snapshot으로 제공한다. 임의 코드의 `http://localhost:3000` 호출을 자동으로 `http://localhost:53000`으로 바꾸려면 프록시, SDK, 또는 런타임 주입이 필요하다.
- daemon은 OS 전체 listening port를 감시하고 표시하지만, 이미 외부 터미널에서 성공적으로 bind한 임의 프로세스를 사후에 다른 포트로 이동시킬 수는 없다.
- 컨테이너의 가상 오버레이 네트워크 같은 투명 라우팅은 네이티브 드라이버, per-process 런타임 주입, 또는 모든 traffic이 통과하는 local proxy 계층이 필요하다.
- VS Code 터미널에서 직접 실행된 프로세스는 첫 bind 실패 이후 터미널 출력 기반으로 감지하고, 사용자 확인 후 관리형 재실행으로 복구한다.
- 이미 실행된 외부 프로세스는 포트를 변경할 수 없으므로 감지와 관리 기능만 제공한다.
- 일부 포트 조회 명령은 권한 제한으로 인해 PID 또는 프로세스명을 얻지 못할 수 있다.
- Windows, macOS, Linux의 프로세스 종료 방식과 포트 조회 방식은 다르게 구현해야 한다.

## 12. 성공 기준

- hashed 모드에서 `3000` 포트가 비어 있어도 관리형 프로세스는 가상 포트 범위의 실제 포트로 실행되고 `3000`은 논리 포트로 남는다.
- nearest 모드에서 `3000` 포트가 점유된 상태로 관리형 프로세스를 실행하면 자동으로 `3001` 또는 사용 가능한 인접 포트로 실행된다.
- 사이드 패널에 `요청 포트 -> 실제 포트` 매핑이 표시된다.
- agent snapshot과 실행 프로세스 환경 변수에 논리 라우팅 테이블이 제공된다.
- 사이드 패널이 Daemon, Routing Table, Managed Processes, OS Listening Ports 아코디언으로 구분된다.
- Daemon 섹션에서 PID, 상태, listener 수, route 수, route table 파일 경로를 확인할 수 있다.
- 사이드 패널 UI에서 daemon을 종료하면 daemon snapshot이 disconnected 상태로 전환된다.
- 외부 프로세스가 종료되면 OS Listening Ports 섹션에서 해당 listener가 자동으로 사라진다.
- 터미널에서 명시적 포트를 포함한 서버 명령을 실행하면 daemon이 논리 포트를 실제 포트로 배정하는 재실행 경로가 bind 실패 전부터 제공된다.
- 외부 OS 터미널에서 기존 명령을 그대로 실행해도 hook이 `bind(8000)`을 실제 포트로 바꾸고 daemon의 라우팅 테이블과 사이드 패널에 표시한다.
- 같은 요청 포트를 가진 여러 관리형 프로세스가 각각 다른 실제 포트로 실행될 수 있다.
- 사이드 패널 행 클릭은 브라우저를 열지 않고 선택만 수행한다.
- 사용자가 사이드 패널에서 프로세스를 종료하고 재시작할 수 있다.
- URL 복사와 브라우저 열기 동작은 실행 중인 프로세스의 실제 포트를 기준으로만 수행된다.
- 중지된 프로세스는 이전 URL을 활성 라우팅으로 제공하지 않는다.
- Daphne의 `Couldn't listen on 127.0.0.1:8004: Address already in use` 같은 터미널 listen 실패가 감지되고 라우팅 재실행을 제안한다.
- 포트 탐색 실패, 프로세스 실행 실패, 권한 부족 상황이 사용자에게 명확히 표시된다.

## 13. 테스트 계획

- Port Scanner 단위 테스트
  - 사용 중인 포트 감지
  - 사용 가능한 포트 감지
  - 인접 포트 탐색
  - 탐색 범위 초과 처리

- Process Launcher 단위 테스트
  - 충돌 없는 실행
  - 충돌 시 실제 포트 주입
  - 프로세스 종료 상태 반영
  - 재시작 시 동일 요청 포트 기준 재탐색

- Sidebar View 테스트
  - 프로세스 목록 렌더링
  - 상태 변경 반영
  - 액션 버튼 명령 호출

- Terminal Conflict Parser 단위 테스트
  - Daphne listen 실패 메시지에서 host와 port 감지
  - 일반 `EADDRINUSE` 메시지에서 port 감지
  - 실패한 명령의 port를 `${port}` 템플릿으로 치환
  - port가 명령에 없을 때 CLI 인자 주입 모드 선택

- 통합 테스트
  - 테스트 서버가 `3000`을 점유한 상태에서 새 서버를 실행하면 `3001`로 라우팅되는지 확인
  - 여러 프로세스가 같은 요청 포트를 사용할 때 순차적으로 `3001`, `3002` 등으로 할당되는지 확인

## 14. 향후 확장

- 프로젝트별 포트 프로필 저장
- 프레임워크별 자동 포트 감지
  - Vite
  - Next.js
  - React Scripts
  - Express
  - Spring Boot
- VS Code task/debug configuration 자동 패치 제안
- 원격 개발 환경 지원
- 충돌 포트를 점유한 프로세스 종료 제안
- 포트 사용 히스토리와 최근 URL 목록 제공
