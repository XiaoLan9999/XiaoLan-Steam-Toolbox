# 工具箱账号与同步服务

新客户端可以直接注册工具箱账号。同一个工具箱账号在不同设备间共享语言、主题、后台节能和关窗方式，也可以按 SteamID 保存黑名单、自建分组（包括自己命名的“白名单”）、颜色和成员。每个工具箱账号拥有独立的存储空间；两人选择同一个 SteamID 时，各自只会读到自己的内容。Steam 登录、Steam Guard 和手机令牌由设备本地处理。

注册时选择 3 到 32 个字符的用户名，以字母或数字开头，可使用中英文、数字、点、下划线和短横线。字母大小写等同，全角兼容字符会归一化。工具箱密码为 12 到 128 个字符。请为工具箱选择独立密码。此版支持用户名和密码登录，尚无邮件找回流程。

在工具箱中完成 Steam 登录后，可以将该 Steam 账号绑定到个人工具箱账号。桌面端核对当前 Steam 社区会话，服务端在当前用户的私有空间中记录 SteamID 和绑定时间。绑定用于选择同步的账号，不能作为身份凭据、密码找回凭据或 Steam 社区操作授权。每位用户最多关联 64 个 Steam 账号。解绑保留已有云端名单，重新绑定后可继续同步。

升级现有部署时保留原卷和 `.env`。已有共享名单继续保存在 `lists.sqlite`，其密钥仅适用于旧版接口。持有此密钥的设备可以读写全部**旧版**名单。账号、密码校验值、会话摘要和新数据保存在同卷独立的 `accounts.sqlite`。注册不会认领或迁移旧库中的数据。要带入此前的名单，可在自己的设备上将旧库名单合并到本机，再通过自己的工具箱账号上传。SQLite 数据及备份中有可读的名单和设置，存放在管理员控制的私有目录内。

## Docker 部署

把 `services/list-sync` 整个目录复制到服务器。在装有 Docker Compose 的 Linux 主机上运行 `docker compose up -d --build` 即可启用账号注册。只有需要兼容共享密钥的旧客户端时，才需用下面的命令在新部署中创建旧版密钥。升级时继续使用已有的 `.env`。

```sh
umask 077
( set -C && key="$(openssl rand -hex 32)" && printf 'SYNC_TOKEN=%s\n' "$key" > .env )
docker compose up -d --build
```

Compose 将服务映射到服务器的 `127.0.0.1:47281`。为远程工具箱配置 HTTPS 域名。在域名已经指向此主机且反向代理已就绪时，可将以下站点加入宿主机的 Caddy 配置，用你的域名替换示例值。请将代理的请求头、请求正文及含账号 ID 的访问路径排除在日志之外。部署细节见 [Caddy 反向代理指南](https://caddyserver.com/docs/quick-starts/reverse-proxy)。

```caddyfile
lists.example.com {
    handle /v2/* {
        reverse_proxy 127.0.0.1:47281
    }
    respond 404
}
```

在工具箱的账号界面输入 `https://你的域名` 注册或登录。局域网外也可以使用 SSH 隧道，在本机选择 `http://127.0.0.1:47281`。若只允许现有用户登录，在 `.env` 中设置 `SYNC_REGISTRATION=closed` 并运行 `docker compose up -d`。本服务适合小规模自托管，默认最多 256 名注册用户。每小时全站最多 48 次注册尝试，同一直接连接地址最多 10 次。反代部署可在代理层另设每位访问者的限流策略。

旧客户端使用共享密钥时，私下从服务器查看 `.env`，将 `SYNC_TOKEN=` 后的值填入旧版同步密钥框。遇到版本冲突时重新预览再操作。轮换旧密钥后用 `docker compose up -d` 重建容器。

## 直接用 Node 运行

需要 Node.js 24 或更新版本。使用环境变量或可选的 `.env`，无需安装 npm 依赖。

```sh
node --test checks.mjs
node --env-file-if-exists=.env server.mjs
```

默认监听 `127.0.0.1:47281`，数据位于当前目录的 `state/`。需要调整时在 `.env` 中指定 `SYNC_HOST`、`SYNC_PORT` 或 `SYNC_DATA`。在同一台机器测试时，工具箱可填 `http://127.0.0.1:47281`。

## 备份和恢复

Node 直接运行时，先正常停止进程，将完整的 `state/` 复制到私有备份位置，再启动服务。恢复时将这份副本放入新的空目录，把 `SYNC_DATA` 指向恢复目录后启动。保留旧目录直到确认各账号的名单正确。

Docker 使用命名卷。以下命令短暂停止服务，把卷归档为仅当前用户可读的文件。请留存同步密钥或在恢复后更换密钥。

```sh
umask 077
backup="$(mktemp --suffix=.tar.gz lists-backup-XXXXXX)"
docker compose stop sync
docker compose run --rm --no-deps -T sync tar -czf - -C /var/lib/list-sync . > "$backup"
docker compose start sync
tar -tzf "$backup"
```

恢复时使用一个**此前未使用过的** Compose 项目名，在新卷内验证备份。先停止当前服务以释放端口，原卷可以用于回退。以下示例中的 `$backup` 是已核对的备份路径。

```sh
docker compose stop sync
docker compose -p lists-restored run --rm --no-deps -T sync tar -xzf - -C /var/lib/list-sync < "$backup"
docker compose -p lists-restored up -d
```

## 接口

新客户端使用 `POST /v2/auth/register`、`POST /v2/auth/login` 提交 JSON 对象 `{username,password}`，成功返回 `{username,token,expiresAt}`。注册返回 201，登录返回 200。后续请求携带 `Authorization: Bearer <本次登录的令牌>`。服务使用独立随机盐和异步 scrypt（N=131072、r=8、p=1）验证密码，256 位随机会话令牌在库中仅保存摘要，30 天到期。每个账号最多保留 16 个会话，`POST /v2/auth/logout` 撤销发起请求的会话。参数依据见 [OWASP 密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)。

使用 `GET/PUT /v2/settings` 存取设置，`GET/PUT /v2/lists/{SteamID}` 存取该账号下对应 SteamID 的名单。首次 GET 返回 404，首次写入携带 `If-None-Match: *`，更新携带最近的 `If-Match`。PUT 成功返回 204 和新 ETag。凭据无效返回 401，注册关闭返回 403，用户名已占用返回 409，写入冲突返回 412，频率、并发或配额超限返回 429。每个工具箱账号最多保存 64 份 Steam 名单。

`GET /v2/steam-links` 返回当前工具箱用户关联的 Steam 账号。使用 `PUT /v2/steam-links/{SteamID}` 绑定，使用 `DELETE /v2/steam-links/{SteamID}` 解绑。三种请求都携带用户会话且请求体为空，成功返回 200 和 `{links: [{steamId, linkedAt}]}`，时间为 UTC ISO 字符串。重复绑定保留首次绑定时间。反向代理需放行上述方法并转发 `X-Toolbox-Require-Link` 请求头。

新版客户端访问 `/v2/lists/{SteamID}` 时发送 `X-Toolbox-Require-Link: 1`。服务端在读写事务中核对绑定状态，未绑定或已解绑返回 403。兼容旧版客户端时，省略该请求头仍可读写当前工具箱用户自己的名单。升级时已有名单不会自动绑定。

工具箱请求 `/v1/lists/{账号SteamID}`，在请求头中携带 `Authorization: Bearer <同步密钥>`。`GET` 返回名单和强 ETag，首次使用返回 404。`PUT` 以 JSON 发送文档，首次写入需要 `If-None-Match: *`，更新需要上次读取的 `If-Match`。写入成功返回 204 和新的 ETag。版本冲突返回 412，缺少前置条件返回 428。单个请求上限 1 MiB，每个账号最多 250 个分组，黑名单与全部分组成员共计最多 10,000 项。
