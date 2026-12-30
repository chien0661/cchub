# CCHub

Quản lý nhiều dự án Claude Code từ một kho chung: skill, agent, hooks và MCP được cài một lần, mọi dự án dùng chung và cập nhật chung.

Đã xong: kho chung và migrate (GĐ1), daemon + nhiều session tmux (GĐ2), Telegram (GĐ3).
Sắp làm: app desktop (GĐ4).

## Cách hoạt động

```
~/.cchub/
  library/                     git repo = plugin marketplace "cchub" của Claude Code
    .claude-plugin/marketplace.json
    plugins/cw-core/           agents, task skills, scripts, templates (từ claude-workspace-template)
    plugins/cw-memory/         claude-mem hooks + memory skills
    plugins/cw-atlassian/      jira, confluence
    shared/CLAUDE.base.md      rules chung, dự án import bằng @
    shared/settings.base.json  permissions/env chung, merge vào settings của dự án
    shared/docs/guide/         tài liệu tham khảo của template
    mcp-servers/               MCP server dùng chung (build một lần)
  projects.json                danh sách dự án
  sources/                     clone các repo GitHub đã import
  backups/                     .tgz + báo cáo của mỗi lần migrate
```

Mỗi dự án chỉ còn lại phần riêng của nó: `PROJECT.md`, `.mcp.json`, `.env`, `docs/tasks`, `docs/lessons-learned`, cộng với:
- `CLAUDE.md`, có một khối `cchub:begin … cchub:end` import rules chung;
- `.claude/settings.json`, có `extraKnownMarketplaces.cchub` và `enabledPlugins` (scope project).

Claude Code chép plugin vào `~/.claude/plugins/cache/cchub/<plugin>/<version>`. Muốn dự án nhận bản mới thì version phải tăng, và CCHub tự tăng version khi nội dung thay đổi.

## Cài đặt

```bash
cd ~/Workspace/ai-template/cchub
npm install && npm run build
ln -sf $PWD/packages/cli/dist/index.js ~/.local/bin/cchub   # lệnh `cchub` (không phụ thuộc phiên bản nvm)
```

## Lệnh

```bash
# Kho
cchub lib import-template ~/Workspace/ai-template/claude-workspace-template   # chạy lại mỗi khi template thay đổi
cchub lib add anthropics/skills/skills/pdf          # GitHub: owner/repo[/subdir][@ref] hoặc URL
cchub lib add ~/some/folder                          # folder local: plugin, marketplace, folder skill, hoặc bundle .claude
cchub lib ls
cchub lib update                                     # pull upstream + bump plugin sửa tay + commit + cập nhật mọi dự án
cchub lib log

# Dự án
cchub project add ~/Workspace/xyz -p cw-core,cw-memory
cchub project plugins xyz cw-core,cw-atlassian
cchub status                                         # version, drift, override, file cũ còn sót
cchub update                                         # đưa mọi dự án lên version của kho

# Migrate một bản copy claude-workspace
cchub import ~/Workspace/personal/products/medizen --dry-run
cchub import ~/Workspace/personal/products/medizen
cchub import <dir> --keep test,complete-task         # giữ skill/agent đã sửa làm override
```

Sửa skill trực tiếp trong `~/.cchub/library/plugins/...` rồi chạy `cchub lib update`: CCHub tự tăng version, commit, và cập nhật mọi dự án.

## Quy tắc migrate

- Trước khi thay đổi gì cũng tạo backup `.tgz` (không kèm `node_modules`) và báo cáo `.md` trong `~/.cchub/backups/`.
- File giống hệt template: xóa, vì giờ đã lấy từ plugin.
- File khác template:
  - Bản copy **cùng version** với template: giữ lại làm override trong `.claude/skills|agents` của dự án, có vá lại đường dẫn.
  - Bản copy **cũ hơn**: thay bằng bản của kho, diff được ghi vào báo cáo. Dùng `--keep <tên>` hoặc `--keep-all-modified` để giữ lại.
- Skill, script và MCP server không có trong template: giữ nguyên.
- Hooks cũ trong `settings.json` (trỏ tới `.claude/hooks/`) được gỡ bỏ, vì plugin đã cung cấp.
- Khôi phục: `tar xzf ~/.cchub/backups/<tên>-<thời gian>.tgz -C <thư mục cha>`.

Lần đầu mở dự án bằng `claude`, cần chấp nhận hộp thoại trust thì plugin scope project mới được load.

## Daemon và session (GĐ2)

Daemon (`cchub daemon install` → systemd user service `cchub.service`, có linger) giữ một tmux server riêng (`tmux -L cchub`):
- mỗi dự án là một tmux session, mỗi session Claude là một window `s-<id>`;
- `claude` được chạy với `--settings ~/.cchub/bridge-settings.json`, file này khai báo hooks gọi `~/.cchub/bin/hook.mjs` để gửi sự kiện về daemon (`127.0.0.1:47821`, có token Bearer). Hooks này chỉ áp dụng cho session do CCHub mở.
- Token và port của daemon được đọc từ `~/.cchub/config.json` (quyền 600), không truyền qua biến môi trường. Biến môi trường của session, gồm cả `.env` của dự án, đi qua một file tạm quyền 600, được nạp rồi xoá ngay, nên không hiện trong `ps`.
- tmux server chạy trong một systemd scope riêng (`cchub-tmux-*`), không nằm trong cgroup của `cchub.service`: daemon stop/crash/OOM không kéo theo session. Áp dụng khi tmux server được tạo mới.
- Daemon restart đúng lúc Claude đang chờ Allow/Deny: hook tự gửi lại yêu cầu khi daemon lên lại, nút Allow/Deny mới hiện trên Telegram.
- Trạng thái lấy từ hooks: `starting → idle ⇄ working → waiting (hỏi quyền / trust folder) → exited`.

```bash
cchub daemon install | status | restart | uninstall
cchub s new <project> [-w] [-t title] [-m "prompt đầu tiên"] [--mode default|auto|plan] [-a]
cchub s ls
cchub s send <id> "nội dung"       # gõ vào Claude (bracketed paste + Enter)
cchub s screen <id> [-n 60]        # xem màn hình
cchub s attach <id>                # vào terminal thật (thoát: Ctrl-b d)
cchub s keys <id> Down Enter       # gửi phím tmux
cchub s trust <id>                 # trả lời Yes cho "trust this folder"
cchub s interrupt|resume|kill <id> [--remove-worktree]
```
`-w` tạo git worktree ở `~/.cchub/worktrees/<project>/<id>`, nhánh `cchub/<id>`. Chỉ dùng được khi folder dự án là git repo.

## Telegram (GĐ3)

Một bot, một supergroup có bật Topics, mỗi session một topic.

1. Tạo bot với [@BotFather](https://t.me/BotFather) (`/newbot`), sau đó chạy `cchub telegram setup <token>`.
2. Nhắn riêng cho bot `/whoami`, sau đó chạy `cchub telegram allow <id>`.
3. Tạo group, bật **Topics**, thêm bot làm **admin** có quyền *Manage topics*, rồi gửi `/bind` trong group.

Trong group:
- `/menu` (hoặc `/start`): bảng nút bấm cho mọi lệnh. Ở General: Sessions, New session (chọn project bằng nút), Projects, Machines, Usage, Adopt, Sync library. Trong topic của session: Screen, Status, Esc, Trust, Get file, Keys, phím nhanh (Enter ↑ ↓ 1 2 3) để trả lời hộp thoại trong terminal, Resume, Kill (có xác nhận). Gõ `/` cũng hiện danh sách lệnh kèm mô tả.
- General: `/projects`, `/sessions`, `/new <project> [wt] [mode=default]`.
- `/usage` (gõ ở đâu cũng được): mức dùng gói Claude của từng máy, gồm phiên 5h, tuần và theo model, kèm giờ reset. Số liệu giống `/usage` trong Claude, lấy bằng token đăng nhập sẵn có trên máy (chỉ đọc, không refresh). Ở terminal: `cchub usage`.
- Trong topic của một session: gõ chữ bình thường là gửi cho Claude. Các lệnh `/screen`, `/esc`, `/keys Down Enter`, `/trust`, `/resume`, `/kill`.
- Câu trả lời cuối của Claude được gửi vào topic; trả lời dài được gửi thành file `.md`.
- Khi Claude xin quyền chạy tool (hook `PermissionRequest`), bot gửi nút **Allow / Deny**. Không ai bấm trong `cchub telegram timeout` giây (mặc định 300) thì hộp thoại hiện ra trong terminal như bình thường.
- `/get <đường dẫn> [doc]` trong topic: bot gửi file từ máy chạy session (đường dẫn tương đối tính từ folder của session). Ảnh/video hiện trực tiếp; thêm `doc` để nhận file gốc.
- Câu trả lời của Claude được đổi từ Markdown sang định dạng của Telegram: in đậm, khối code, link, bảng căn cột. Nếu Telegram không nhận định dạng thì gửi lại dạng chữ thường.
- Khi Claude dừng ở một hộp thoại trong terminal (xin quyền, câu hỏi, tin nhắn từ session khác chờ duyệt...), bot gửi thông báo kèm nút Screen / Enter / Esc / ↑ ↓ / 1 2 3 để trả lời từ điện thoại.
- Cảnh báo usage: khi một hạn mức vượt 80% hoặc 95% bot nhắn vào General, và báo lại khi đã reset. Đổi mức: `cchub telegram usage-alerts 70,90`, tắt: `cchub telegram usage-alerts off`.
- Câu trả lời dễ đọc (tắt mặc định, câu trả lời được gửi nguyên văn): khi bật, câu trả lời dài (từ 500 ký tự hoặc có bảng) được một Claude nhỏ (Haiku, chạy `claude -p` không công cụ) viết lại cho dễ đọc trên điện thoại: một dòng kết quả, các ý chính, và mục "👉" gom những gì cần anh trả lời. Nút "📄 Full reply" hiện bản gốc. Nếu viết lại lỗi, quá 60 giây hoặc làm mất link thì gửi bản gốc. `/friendly` trong một topic bật/tắt cho session đó, trong General bật/tắt cho tất cả. Đổi model: `friendlyModel` trong mục `telegram` của `~/.cchub/config.json`. Mỗi lần viết lại tính vào usage của gói (rất ít).
- Chỉ user trong allowlist mới điều khiển được bot. Token lưu ở `~/.cchub/config.json` (quyền 600).

### Claude chủ động gửi ảnh, video, kết quả test

Mỗi session do CCHub mở có sẵn lệnh `~/.cchub/bin/send-to-telegram` (được cho phép sẵn trong `bridge-settings.json`, không hỏi quyền) và được dặn qua `--append-system-prompt` là tự gửi khi có: screenshot UI, video demo, báo cáo test, biểu đồ, file xuất ra.

```bash
send-to-telegram -c "42 passed, 1 failed: test_login" playwright-report/index.html junit.xml
send-to-telegram before.png after.png          # nhiều ảnh/video → gửi thành album
send-to-telegram demo.webm                     # video; webm/mov/mkv được đổi sang MP4 nếu có ffmpeg
send-to-telegram --doc fullpage.png            # gửi file gốc, không nén
send-to-telegram -m "Đang chạy migrate, ~5 phút"   # chỉ gửi ghi chú
pytest 2>&1 | tail -30 | send-to-telegram -m -     # ghi chú lấy từ stdin
```

- Ảnh: png/jpg/webp (≤ 10 MB, nếu không sẽ gửi dạng file). Screenshot quá dài mà Telegram từ chối thì tự gửi lại dạng file.
- Video: mp4 phát trực tiếp. Video khác cần `sudo apt install ffmpeg` để tự đổi sang MP4, nếu không có thì gửi dạng file.
- Tối đa 50 MB mỗi file (giới hạn của Bot API). Lệnh trả lỗi rõ ràng để Claude tự nén/cắt.
- Session trên node: file được chuyển qua hub (base64 trong WebSocket) rồi hub gửi lên Telegram.
- Từ terminal: `cchub s file <id> a.png b.mp4 -c "chú thích"`.
- Session mở trước bản cập nhật này chưa có hướng dẫn trong system prompt: `/kill` rồi mở lại, hoặc nhắn cho Claude dùng lệnh trên.

### Đưa session đang chạy ngoài terminal vào CCHub

Claude Code ghi mỗi session đang chạy vào `~/.claude/sessions/<pid>.json`. CCHub dựa vào đó để tìm các session không do nó mở, dừng bản trong terminal, rồi chạy tiếp **đúng cuộc hội thoại đó** (`claude --resume`) trong tmux của CCHub. Sau đó session có topic Telegram riêng, và terminal nào cũng vào lại được bằng `cchub s attach <id>` (thoát ra: Ctrl-b d, session vẫn chạy).

```bash
cchub adopt -l                 # các session Claude đang chạy ngoài CCHub
cchub adopt 2035569            # theo pid (hoặc session id); hỏi trước khi dừng bản trong terminal
cchub adopt                    # trong folder dự án: session đang chạy ở đây, hoặc hội thoại gần nhất (--continue)
cchub adopt 2035569 -k --no-attach   # không hỏi, không attach
```

- Cách gọn nhất: trong terminal gõ `/exit` để thoát Claude, rồi gõ `cchub adopt` ngay tại đó. Hội thoại chạy tiếp trong tmux, terminal được attach vào luôn, và Telegram cũng điều khiển được.
- Từ Telegram (General): `/adopt` liệt kê các session ngoài terminal, có nút **Take over**. Tiện khi đã rời máy mà vẫn còn một session để trong terminal.
- Các flag `--permission-mode`, `--model`, `--add-dir`, `--dangerously-skip-permissions` của bản gốc được giữ nguyên.
- Nếu Claude đang làm dở một lượt (`busy`) thì phải thêm `-f`, vì lượt đó sẽ mất. Nên chờ nó xong.
- Folder không phải dự án đã đăng ký vẫn được: session mang tên `ext-<tên folder>`.

Mở session mới đã thuộc CCHub ngay từ đầu: thay `claude` bằng `cchub cc` (= `cchub claude`) trong bất kỳ folder nào. Tham số cho claude đặt sau `--`, ví dụ `cchub cc -- --model opus`.

## Nhiều máy: hub + node

Một máy làm **hub**: giữ bot Telegram và nhận kết nối từ các máy khác. Mỗi máy còn lại là một **node**: chạy Claude/tmux như bình thường và tự gọi ra hub qua WebSocket (đi qua Tailscale, không cần mở port trên router).

```
Telegram ── hub (zbook, 100.97.29.125:47822) ──ws── node "win" (WSL2)
                    └── session của chính hub        └── session của node
```

- Topic của session trên node có tiền tố tên máy, ví dụ `[win] du-an · ...`.
- `/machines` liệt kê các máy. `/new win:du-an` tạo session trên một máy cụ thể; nếu tên dự án chỉ có trên một máy thì `/new du-an` là đủ.
- Duyệt quyền (Allow/Deny), ảnh/file, `/screen`, `/esc`... chạy y như với session cục bộ. Ảnh được hub tải về rồi chuyển sang node.
- Node mất kết nối thì session trên node vẫn chạy, quyền hỏi ở terminal, và node tự kết nối lại (chờ từ 1s tăng dần tới 30s). Hub báo "went offline" nếu máy mất quá 60s.
- Mỗi máy có token riêng; hub chỉ lưu sha256 của token. Thu hồi bằng `cchub hub remove-machine <name>`.

Trên hub (làm một lần):

```bash
cchub hub init --name zbook          # nghe trên IP Tailscale (tailscale ip -4)
cchub hub add-machine win            # in ra lệnh join kèm token, chỉ hiện một lần
cchub hub machines                   # xem máy nào đang online
```

### File lớn hơn 20 MB

Bot trên `api.telegram.org` chỉ tải được file tối đa 20 MB. File lớn hơn thì cchub báo và gợi ý cách khác (gửi link, chia nhỏ). Muốn gửi file tới 2 GB qua Telegram, chạy server Telegram Bot API riêng trên **hub**:

1. Lấy `api_id` và `api_hash` ở https://my.telegram.org → API development tools.
2. Chạy server (Docker), dữ liệu đặt ở cùng đường dẫn trên máy và trong container:
   ```bash
   sudo mkdir -p /var/lib/telegram-bot-api
   docker run -d --name tg-bot-api --restart unless-stopped \
     -p 127.0.0.1:8081:8081 \
     -e TELEGRAM_API_ID=<api_id> -e TELEGRAM_API_HASH=<api_hash> -e TELEGRAM_LOCAL=1 \
     -v /var/lib/telegram-bot-api:/var/lib/telegram-bot-api \
     aiogram/telegram-bot-api
   ```
3. Chuyển bot sang server đó (tự log out bot khỏi `api.telegram.org`, rồi khởi động lại daemon):
   ```bash
   cchub telegram local-api http://127.0.0.1:8081
   ```
   Nếu daemon không đọc được file trong `/var/lib/telegram-bot-api` thì cấp quyền đọc cho user chạy cchub. Mount ở chỗ khác thì thêm `--files /var/lib/telegram-bot-api=/đường/dẫn/trên/máy`.
4. Quay lại như cũ: `cchub telegram local-api off` (Telegram có thể từ chối bot tối đa 10 phút sau khi đổi).

File gửi tới session ở **máy khác** đi qua kết nối hub, nên tối đa khoảng 180 MB.

### Trang web quản lý (hub)

Hub mở một trang web trên IP Tailscale của nó, cổng `47823` (đổi bằng `"uiPort"` trong `~/.cchub/config.json`, `0` để tắt).
Không bao giờ mở ra `0.0.0.0`: điện thoại/máy tính phải bật Tailscale.

- Đăng nhập: gõ `/ui` trong Telegram (hoặc `cchub ui` trên hub) để nhận link dùng một lần, hết hạn sau 10 phút.
  Link đặt cookie đăng nhập 30 ngày (giữ qua các lần daemon khởi động lại).
- Tab **Máy**: online/offline, CPU/RAM/đĩa (đĩa ≥95% báo đỏ), **+ Thêm máy** (tạo token và lệnh `cchub node join`,
  chỉ hiện một lần), **Token mới** (token cũ hết hiệu lực, máy bị ngắt ngay), **Thu hồi**, **Cập nhật**, **+ Session**.
- Tab **Session**: mọi session của mọi máy; xem màn hình, bấm phím (↑ ↓ Enter Esc 1 2 3) cho hộp thoại, nhắn cho Claude,
  Resume, Esc, Tắt.
- Token của node không bao giờ gửi qua Telegram hay ghi vào log.

### Cài node trên Windows (WSL2)

1. PowerShell (admin): `wsl --install -d Ubuntu`, khởi động lại máy.
2. Trong Ubuntu, bật systemd: thêm vào `/etc/wsl.conf`
   ```ini
   [boot]
   systemd=true
   ```
   rồi chạy `wsl --shutdown` trong PowerShell và mở lại Ubuntu.
3. Cài các thứ cần thiết:
   ```bash
   sudo apt install -y tmux git build-essential
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
   curl -fsSL https://claude.ai/install.sh | bash      # rồi chạy `claude` một lần để đăng nhập
   curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up
   ```
4. Cho WSL truy cập GitHub (`gh auth login` hoặc thêm SSH key), sau đó:
   ```bash
   git clone git@github.com:chien0661/cchub.git && cd cchub && npm ci && npm run build && ln -sf "$PWD/packages/cli/dist/index.js" ~/.local/bin/cchub
   cchub library clone git@github.com:<you>/cchub-library.git           # kho chung (xem mục dưới)
   cchub project add ~/code/du-an -p cw-core
   cchub node join ws://100.97.29.125:47822 win <token>                 # tự cài service systemd
   ```
5. Không cho WSL tự tắt: thêm vào `%UserProfile%\.wslconfig`
   ```ini
   [wsl2]
   vmIdleTimeout=-1
   ```
   Đồng thời tắt sleep của Windows khi cắm điện, nếu muốn điều khiển từ xa lúc vắng mặt.

Nên để code dự án trong ổ của WSL (`~/code/...`) thay vì `/mnt/c/...`, vì đọc file qua `/mnt/c` chậm hơn nhiều.

### Windows chạy thẳng (không WSL)

cchub chạy thẳng trên Windows: session nằm trong [psmux](https://github.com/psmux/psmux) (bản giống tmux cho Windows) và Claude là `claude.exe` bản Windows. Session vẫn chạy khi daemon khởi động lại hoặc tự cập nhật, giống tmux trên Linux. CI `windows` chạy thử trên `windows-latest` ở mỗi PR.

Cài một lần, trong **PowerShell** (không cần quyền admin, trừ Chocolatey):
```powershell
winget install OpenJS.NodeJS.LTS Git.Git        # Node 22 và Git for Windows (Claude dùng Git Bash làm shell)
choco install psmux -y                          # hoặc: winget install psmux / scoop install psmux
irm https://claude.ai/install.ps1 | iex         # claude.exe vào %USERPROFILE%\.local\bin
[Environment]::SetEnvironmentVariable('Path', "$env:USERPROFILE\.local\bin;" + [Environment]::GetEnvironmentVariable('Path','User'), 'User')
```
Mở PowerShell mới, rồi:
```powershell
claude                                          # đăng nhập một lần (hoặc /login từ Telegram sau khi join)
git clone https://github.com/chien0661/cchub.git $HOME\cchub; cd $HOME\cchub; npm ci; npm run build
Set-Content $HOME\.local\bin\cchub.cmd "@node `"$HOME\cchub\packages\cli\dist\index.js`" %*"
cchub library clone https://github.com/<you>/cchub-library.git
cchub project add C:\code\du-an -p cw-core
cchub node join ws://<ip-tailscale-của-hub>:47822 win-native <token>   # tự tạo task "CCHub daemon" chạy lúc đăng nhập Windows
```
- Daemon chạy ẩn qua Task Scheduler (task `CCHub daemon`, lúc đăng nhập). Log: `%USERPROFILE%\.cchub\daemon.log`.
- Xem một session ngay trên máy: `cchub s attach <id>` (psmux attach).
- Chưa hỗ trợ trên Windows: `adopt` (nhận session mở ngoài cchub), báo bản sao trùng, theo dõi agent-bridge chết.
- Nếu máy đang chạy cchub trong WSL, dùng **tên máy khác** (ví dụ `win-native`) để hai daemon không tranh nhau một tên.

### Đồng bộ kho chung giữa các máy

Kho (`~/.cchub/library`) là một git repo. Chỉ cần gắn nó với một repo private (ví dụ trên GitHub) là các máy dùng chung được.

```bash
# máy đang có kho (hub), làm một lần
cchub library remote git@github.com:<you>/cchub-library.git
cchub library push

# máy mới
cchub library clone git@github.com:<you>/cchub-library.git

# hằng ngày
cchub library push      # sửa skill/agent xong: commit (tự tăng version) + push; các máy online tự pull
cchub library pull      # kéo về + cài dependency + cập nhật mọi dự án trên máy này
cchub library status    # còn gì chưa push/pull
```

- Trong file có đường dẫn tuyệt đối tới kho (agents, docs...). Git lưu chúng dưới dạng `@@CCHUB_LIBRARY@@`, và mỗi máy tự thay bằng đường dẫn của mình khi checkout, nhờ một git filter (`.gitattributes`). File trên ổ đĩa luôn là đường dẫn thật.
- `node_modules` không được commit. `clone`/`pull` tự chạy `npm ci` cho plugin và MCP server.
- Sau `push`, hub bảo mọi máy đang online `pull`. Nếu node là bên push thì hub cũng tự pull. Trên Telegram, `/libsync` kéo kho mới về mọi máy.
- Hai máy cùng sửa một file thì `pull` dừng lại và báo xung đột, không tự gộp. Khi đó cần sửa tay trong `~/.cchub/library`.

## Các session làm việc cùng nhau

Mọi session CCHub chạy kèm MCP **agent-bridge** (từ kho `mcp-servers/agent-bridge-server`, cần bản 1.2.0 cho GĐ3). Mỗi session có tên `claude-<id>`; các session cùng dự án thấy nhau bằng `list_peers`, nhắn nhau bằng `send_message`, và chia việc bằng `claim_files`.

**Nhắn tin (GĐ1).** Daemon theo dõi hộp thư `.agent-bridge/messages.jsonl` của dự án và gõ một dòng nhắc vào tmux của người nhận (Claude Code xếp hàng input khi đang bận; không bao giờ gõ khi đang có hộp thoại). Mỗi tin hiện ở topic Telegram của cả hai bên dưới dạng `↔️ a → b: …`.
- `/peers [on|off]`: xem các session cùng dự án; `off` tắt dòng mirror. CLI: `cchub peers [project]`.
- `/mute <id> [phút]` và `/unmute <id>`: ngừng nhắc session đó (thư vẫn nằm trong inbox).
- Chống vòng lặp: agent-bridge giới hạn số lượt mỗi thread (`BRIDGE_MAX_TURNS`, mặc định 6); CCHub giới hạn 6 lần nhắc mỗi cặp trong 10 phút và dừng cặp đó sau 20 lần/giờ (báo ở topic, `/unmute` để tiếp tục).

**Chia việc (GĐ2).** `claim_files` trước khi sửa file dùng chung; tài nguyên dùng chung (DB, cổng, preview) claim dưới dạng `resource:<tên>`. Claim tự nhả khi session thoát hoặc bị kill.
- `/board` (CLI: `cchub board`): các session và claim của dự án. Claim/nhả hiện thành một dòng gộp trong topic.
- Hook chặn-một-lần (edit guard): sửa file đang bị session khác claim thì lần sửa **đầu** bị từ chối kèm lý do ("claimed by …, chưa sửa"), lần thử lại trong 10 phút sẽ qua (kèm nhắc). Chỉ cảnh báo, không khoá.

**Trùng lặp (GĐ3, cùng máy).**
- Cùng một cuộc hội thoại mở ở hai process (ví dụ terminal và CCHub): khoảng 30 giây daemon phát hiện, báo ở topic: `⚠ This conversation is also open outside CCHub (pid N, …)` kèm nút **🛑 Stop the outside copy** (chỉ dừng đúng pid đó, daemon kiểm lại pid vẫn là bản trùng).
- `cchub adopt -l` và `/adopt` không còn ẩn các process này: chúng hiện với dấu `⚠ duplicate of <id>`. Dừng bằng `cchub adopt --stop-duplicate <pid>` (hoặc nút trong `/adopt`). `adopt <pid>` từ chối bản trùng, không kill gì.
- Hai session cùng repo + cùng branch mà không dùng worktree: khi tạo (`cchub s new`, `cchub claude`, `/new`) có cảnh báo `⚠ <id> already works on <repo>@<branch> here; use a worktree (wt) …`. Chỉ cảnh báo, không chặn; thư mục không phải git thì bỏ qua.

**Nhiều máy (GĐ3).** Các session cùng **tên dự án** trên các máy khác nhau (hub + node) cũng nhắn được nhau:
- Tin gửi tới `claude-<id>` không ở máy này, hoặc broadcast (`all`/`*`), được node chuyển lên hub; hub gửi tới máy sở hữu session đó (broadcast: mọi máy khác có dự án). Máy nhận ghi vào hộp thư của mình với cùng `id` và `origin: <máy>`, rồi nhắc người nhận như bình thường. Dòng có `origin` không bao giờ được chuyển tiếp lần nữa; mỗi id chỉ ghi một lần.
- Hub ghi `remote-peers.json` (tên, máy, tiêu đề, trạng thái) vào thư mục bridge của mỗi máy khi danh sách session thay đổi, nên `list_peers` hiện thêm các peer `(remote: <máy>)`.
- Khi link tới hub đứt, node xoá `remote-peers.json` (và hub xoá peer của máy vừa rời); hub xác nhận lại danh sách mỗi 60 giây, agent-bridge bỏ qua danh sách cũ hơn 2 phút (`pushedAt`) nên cảnh báo "no peer named" quay lại. Tin không gửi được (link đứt, máy đích offline, quá 64 KB) được ghi log, ghi sự kiện `failed` vào `.agent-bridge/events.jsonl` và gửi thư hệ thống `not delivered: …` (từ `cchub`) cho người gửi.
- Vòng lặp giữa hai máy: mỗi máy tự đếm giới hạn lượt nhắc (tối đa ~2x ở hai phía); `/unmute` chỉ có tác dụng trên máy đang chạy lệnh.
- **Claim không được chuyển giữa các máy** (mỗi máy có checkout riêng): hãy nhắn nhau để chia việc.
- Cần máy hub chạy bản mới (node cũ không hiểu các method mới, hub bỏ qua và ghi log).

## Phát triển

```bash
npm run build && npm test
CCHUB_HOME=/tmp/hub node packages/cli/dist/index.js ...   # dùng kho tạm để thử
```
