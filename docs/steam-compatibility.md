# 自动获取 Steam 兼容配置

## 使用

首次升级到支持此功能的工具箱后，本机模拟、真实游戏状态、身份读取和免重启截图导入会按实际 DLL 指纹查询兼容配置。已内置或已验证的缓存可离线使用；未知指纹触发下载。使用过本机功能后，每 30 分钟检查一次更新，无界面轮询

设置中新增“Steam 组件兼容配置”，可手动检查，查看当前目录 revision、支持版本和能力。列表不等同于已经连接 Steam 或确认状态可写

获取配置不会修改 Steam 的更新设置，不会恢复之前删除的第三方 DLL，不重启 Steam、不自动开启模拟或恢复写入。已运行的辅助组件不热换地址表；正常的新配置在下一次连接生效，被签名撤回的配置会阻止下一次相关操作

## 信任边界

- Main 从固定的独立 GitHub 数据通道下载，复用更新设置中的镜像／自定义 HTTPS 前缀，不附带账号 Cookie 或认证信息
- 使用固定 Ed25519 公钥验证签名目录，严格校验 schema、最低工具箱版本、单调 revision、精确 DLL 哈希、架构、固定 ABI、方法槽及参数范围
- 内置目录也使用签名数据作为最低 revision 基线，构建时核对公开原始目录与签名目录一致；不会因为首次联网而丢失内置版本的防降级约束
- 缓存以不可变内容文件和原子最高版本记录持久化。最高记录损坏时不静默接受低版本覆盖；可信内置项仍可使用，已签名撤回项不回退到内置配置
- Main 只向辅助组件传递已验证的单项配置路径和精确摘要。组件再核对文件摘要、严格 schema、能力、固定方法槽，以及实际加载对象的 vtable／函数地址
- 辅助组件不独立执行 Ed25519 验签，它信任已验证 Main 提供的摘要；这不是供不可信调用者任意指定本地 JSON 的独立信任根
- PID、启动时间、账号、AppID、游戏许可、写前后检查和所属资源清理保持有效。接口 ABI 变化仍需要升级工具箱，不能仅增加哈希或猜测地址
- Persona／睡觉／VR／Steam Deck 状态不因配置更新而解锁，睡觉写入仍禁用

## 配置维护与发布

源目录为 `resources/steam-compatibility/catalog.json`。修改已审计的方法数据、撤回列表或其它内容时必须递增 `revision`；不能用相同 revision 替换不同内容

签名后只发布 `steam-compatibility.json`，不发布私钥或 Steam 二进制：

```powershell
node scripts/build-steam-compatibility.mjs --key-file .release-keys/update-signing-private.pem
node scripts/publish-steam-compatibility.mjs dist/steam-compatibility.json --dry-run
node scripts/publish-steam-compatibility.mjs dist/steam-compatibility.json
```

若该目录也随新的工具箱程序内置，还须将同一份签名数据更新到 `resources/steam-compatibility/catalog.signed.json`；可用签名器的 `--output` 参数生成，再运行 `node scripts/check-steam-compatibility.mjs` 核对。签名文件只含公开数据及签名，不含私钥

也可通过 `UPDATE_SIGNING_PRIVATE_KEY` 环境变量提供签名材料，不能与 `--key-file` 同时使用。签名器要求私钥匹配固定公钥并拒绝覆盖私钥、输入源或固定公钥源码。发布器会先验证新旧签名和 revision，固定数据通道只允许该 JSON 附件，采用独立非 Latest Release，不改变软件安装包版本

当前目录包含 `11.12.30.07`（presence）、`11.15.70.27` 和 `11.23.65.88`（presence／identity／screenshots）的精确配置。`11.23.65.88` 已完成磁盘映像、7 条接口注册链、24 个方法和 3 个导出的静态审查，没有通过加载未知 DLL 来猜测方法，也没有执行真实状态写入测试
