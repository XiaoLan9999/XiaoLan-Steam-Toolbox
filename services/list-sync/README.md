# 工具箱名单同步服务

这个服务供一个工具箱用户在自己的设备间同步好友黑名单和自建分组（包括自己命名的“白名单”）。每个 Steam 账号单独保存一份名单，内容包括账号 SteamID、名单中的 SteamID、分组名和颜色。其他工具箱设置、聊天内容、Steam 登录状态与手机令牌不在同步范围内。

使用独立的同步密钥。持有它的人可以读写这个服务内**所有账号**的名单，仅将其提供给你自己的设备。SQLite 数据文件和备份含有可读的名单，应放在你控制的目录里。

## Docker 部署

把 `services/list-sync` 整个目录复制到服务器。以下命令适用于装有 Docker Compose 和 OpenSSL 的 Linux 主机。在这个目录下首次创建密钥文件，命令会拒绝替换已有的 `.env`。

```sh
umask 077
( set -C && key="$(openssl rand -hex 32)" && printf 'SYNC_TOKEN=%s\n' "$key" > .env )
docker compose up -d --build
```

Compose 将服务映射到服务器的 `127.0.0.1:47281`。为远程工具箱配置 HTTPS 域名。在域名已经指向此主机且反向代理已就绪时，可将以下站点加入宿主机的 Caddy 配置，用你的域名替换示例值。请将代理的请求头、请求正文及含账号 ID 的访问路径排除在日志之外。部署细节见 [Caddy 反向代理指南](https://caddyserver.com/docs/quick-starts/reverse-proxy)。

```caddyfile
lists.example.com {
    reverse_proxy 127.0.0.1:47281
}
```

在工具箱的名单同步界面输入 `https://你的域名`。从服务器私下查看 `.env`，将 `SYNC_TOKEN=` 后的值填入同步密钥框。先从保存有完整名单的设备上传，再到其他设备预览并合并。遇到版本冲突时重新预览服务器内容再操作。更新密钥后用 `docker compose up -d` 重建容器，并在各设备输入新值。

## 直接用 Node 运行

需要 Node.js 24 或更新版本。将上面的 `.env` 放在当前目录后执行以下命令，无需安装 npm 依赖。

```sh
node --test checks.mjs
node --env-file=.env server.mjs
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

工具箱请求 `/v1/lists/{账号SteamID}`，在请求头中携带 `Authorization: Bearer <同步密钥>`。`GET` 返回名单和强 ETag，首次使用返回 404。`PUT` 以 JSON 发送文档，首次写入需要 `If-None-Match: *`，更新需要上次读取的 `If-Match`。写入成功返回 204 和新的 ETag。版本冲突返回 412，缺少前置条件返回 428。单个请求上限 1 MiB，每个账号最多 250 个分组，黑名单与全部分组成员共计最多 10,000 项。
