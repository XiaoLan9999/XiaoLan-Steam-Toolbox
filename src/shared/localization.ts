const messages = new Map<string, string>([
  ['Steam 确认的是另一个账号，请核对所选 SteamID 后重新授权', 'Steam confirmed a different account. Check the selected SteamID and authorize again.'],
  ['请选择有效的 Steam 账号', 'Select a valid Steam account.'],
  ['Steam 授权已完成，但 Community 网络连接失败；请检查浏览器能否访问 Steam 社区及当前代理或加速器设置', 'Steam authorization succeeded, but the Community network connection failed. Check browser access to Steam Community and your proxy or accelerator settings'],
  ['请先切换到需要检查的账号', 'Switch to the account you want to check first.'],
  ['账号正在登录或恢复，请稍后检查', 'The account is signing in or recovering. Check again shortly.'],
  ['启动时未能恢复账号连接，请查看账号提示后重试；保存的账号未被删除', 'The saved account could not be reconnected at startup. Review the account message and retry; the saved account was not deleted.'],
  ['当前没有可核验的网页会话，请先登录或稍后重试', 'There is no verifiable web session. Sign in first or try again later.'],
  ['账号或会话已改变，本次检查已取消', 'The account or session changed. This check was cancelled.'],
  ['已核验当前 Steam 网页登录身份；不代表留言权限或客户端在线状态', 'The current Steam web identity is verified. This does not verify comment permissions or Steam client online status.'],
  ['公开名称接口暂时限流，已保留本地名称，请稍后手动刷新', 'The public name service is rate-limited. Local names were retained; refresh manually later.'],
  ['请输入有效的 Steam AppID', 'Enter a valid Steam AppID.'],
  ['截图名称查询已取消', 'Screenshot name lookup was cancelled.'],
  ['HTTP 403 冷却尚未结束，未提交新留言；当前对象和剩余好友保留待发', 'The HTTP 403 cooldown has not ended. No new comment was submitted; the current and remaining recipients stay pending.'],
  ['账号或会话已变更，本次留言恢复核验已取消', 'The account or session changed. This comment recovery check was cancelled.'],
  ['Steam 会话已自动恢复，请查看任务的恢复状态', 'The Steam session was restored. Check the task recovery status.'],
  ['Steam 会话已自动恢复，请在任务列表查看继续安排', 'The Steam session was restored. Check the task list for the resume schedule.'],
  ['自动重试设置无效', 'Invalid automatic retry setting.'],
  ['任务未启用自动重试', 'Automatic retries are disabled for this task.'],
  ['任务停止信息无效', 'Invalid task stop information.'],
  ['任务暂停原因或重试计划无效', 'Invalid task pause reason or retry schedule.'],
  ['应用已重启，任务保持暂停，请手动继续', 'The app restarted. The task remains paused; resume it manually.'],
  ['未知原因', 'Unknown reason'],
  ['旧版 HTTP 403 可能已经送达，该对象已移入待核对；核对后可继续其余待发。为避免重复，未自动重发。', 'A comment reported as HTTP 403 by the older app may already have been delivered. This recipient now needs review. Review it before resuming other pending recipients; it was not resent automatically to prevent duplicates.'],
  ['留言前无法可靠读取目标评论基线，尚未提交留言；请稍后继续原任务', 'The target comment baseline could not be read reliably. No comment was submitted; resume the original task later.'],
  ['读取目标评论区触发 Steam 频率限制（HTTP 429）', 'Reading the target comments hit the Steam rate limit (HTTP 429)'],
  ['Steam 拒绝读取目标评论区（HTTP 403），尚不能确定具体限制原因', 'Steam denied reading the target comments (HTTP 403); the specific restriction is not confirmed'],
  ['读取目标评论区时 Steam 网页登录已失效', 'Steam web sign-in expired while reading the target comments'],
  ['读取目标评论区时无法核验当前登录身份', 'The signed-in identity could not be verified while reading the target comments'],
  ['读取目标评论区时登录会话发生变更', 'The sign-in session changed while reading the target comments'],
  ['读取目标评论区前需要登录 Steam', 'Steam sign-in is required before reading the target comments'],
  ['读取目标评论区时账号发生变更', 'The account changed while reading the target comments'],
  ['读取目标评论区时网络请求失败', 'The network request failed while reading the target comments'],
  ['读取目标评论区时 Steam 服务暂时异常', 'Steam was temporarily unavailable while reading the target comments'],
  ['资料页未提供可核验的目标评论区，暂不能确定留言权限', 'The profile did not provide a verifiable target comment section; eligibility is unknown'],
  ['目标评论区内容不完整或结构无法可靠解析', 'The target comment section was incomplete or could not be parsed reliably'],
  ['暂时无法可靠读取目标评论区', 'The target comment section could not be read reliably'],
  ['尚未提交留言，当前好友保留待发', 'No comment was submitted; this recipient stays pending'],
  ['留言前检查未通过：', 'The pre-send check did not pass: '],
  ['尚未提交留言', 'No comment was submitted'],
  ['资料页明确提示为私密，当前无法留言', 'The profile is explicitly private; comments are currently unavailable'],
  ['留言前网络或服务请求失败，尚未提交留言', 'A network or service request failed before submission; no comment was submitted'],
  ['本次网络或服务请求失败，尚未确定留言权限', 'This network or service request failed; comment eligibility remains unknown'],
  ['网络或服务请求在提交期间中断，发送结果待核对；已跳过本条，不会重复发送', 'The network or service request failed during submission. Delivery is uncertain; this recipient was skipped and will not be sent the comment again.'],
  ['网络或服务请求失败，本条保留待核对并跳过；不会重复发送，将继续其余待发', 'The network or service request failed. This recipient stays uncertain and is skipped without resending; other pending recipients will continue.'],
  ['已确认本次留言成功', 'This comment was confirmed delivered'],
  ['Steam 明确提示该资料页已关闭留言', 'Steam explicitly reports that this profile has disabled comments'],
  ['Steam 明确提示该资料页仅允许好友留言，当前请求被拒绝', 'Steam explicitly reports friends-only comments; this request was denied'],
  ['Steam 明确提示该好友已屏蔽当前账号', 'Steam explicitly reports that this friend has blocked the current account'],
  ['Steam 明确提示当前账号没有此资料页留言权限', 'Steam explicitly reports that the current account cannot comment on this profile'],
  ['Steam 返回的留言结果与权限提示不一致，保留待核对且不会重复发送', 'The comment result conflicts with the permission notice. It stays uncertain and will not be resent.'],
  ['Steam 明确提示当前账号无法向此好友留言；该次投递仍保留待核对', 'Steam explicitly reports that this account cannot comment on this friend; this delivery still needs review.'],
  ['Steam 明确提示无法留言，本条保留待核对并跳过；不会重复发送，将继续其余待发', 'Steam explicitly denied commenting. This delivery stays uncertain and is skipped without resending; other pending recipients will continue.'],
  ['无法核验目标资料页中的当前登录身份', 'The current signed-in identity on the target profile could not be verified.'],
  ['任务已暂停，需手动继续', 'The task is paused. Resume it manually.'],
  ['用户手动暂停任务', 'The user paused this task.'],
  ['用户取消任务', 'The user cancelled this task.'],
  ['登录账号或会话已改变，自动继续已停止，请核对后手动继续', 'The account or session changed. Automatic resume stopped; review the task before resuming manually.'],
  ['界面异常退出，自动继续已停止，请重新加载后手动继续', 'The interface exited unexpectedly. Automatic resume stopped; reload and resume manually.'],
  ['当前账号已切换，自动继续已停止，请切回后手动继续', 'The active account changed. Switch back and resume manually.'],
  ['Steam 网页会话失效，正在等待自动恢复', 'The Steam web session expired. Waiting for automatic recovery.'],
  ['软件已退出，自动继续计划已取消，请启动后手动继续', 'The app closed and automatic resume was cancelled. Reopen and resume manually.'],
  ['Steam 会话尚未准备完成', 'The Steam session is not ready.'],
  ['Steam 会话尚未准备完成，未提交任何留言', 'The Steam session is not ready. No comment was submitted.'],
  ['当前账号或登录状态已改变，自动继续已停止', 'The account or sign-in state changed. Automatic resume stopped.'],
  ['留言请求暂时失败', 'The comment request failed temporarily.'],
  ['任务队列发生错误，请检查记录后手动继续', 'The queue encountered an error. Review the records before resuming manually.'],
  ['当前账号已切换，任务保持暂停，请切回原账号后手动继续', 'The active account changed. Switch back to the original account and resume manually.'],
  ['当前账号已切换，任务保持暂停', 'The active account changed. The task remains paused.'],
  ['Steam 会话仍在恢复，尚未发送留言', 'The Steam session is still recovering. No comment was submitted.'],
  ['自动登录令牌无效', 'The automatic sign-in token is invalid.'],
  ['Steam 账号或会话已变更', 'The Steam account or session has changed.'],
  ['Steam 服务已关闭', 'The Steam service is closed.'],
  ['自动登录令牌已失效，请重新登录', 'The automatic sign-in token has expired. Sign in again.'],
  ['Steam 自动登录暂时失败，将稍后重试；无需反复扫码', 'Automatic Steam sign-in is temporarily unavailable and will retry later. Repeated QR scans are not needed.'],
  ['Steam 登录连接暂时中断，已保留登录信息，正在自动重连；无需重新扫码', 'The Steam sign-in connection was temporarily interrupted. Saved sign-in information was retained and reconnection is automatic; no new QR scan is needed.'],
  ['Steam 登录服务暂时拒绝或限流，已保留登录信息；等待后会自动重连', 'Steam temporarily denied or rate-limited sign-in. Saved sign-in information was retained and reconnection will follow after the wait.'],
  ['Steam 登录服务要求较长等待，已保留登录信息；请稍后手动重连', 'Steam requires a longer wait. Saved sign-in information was retained; reconnect manually later.'],
  ['Steam 登录服务要求的等待时间超出可自动处理范围，已停止本次重连；登录信息仍保留', 'Steam requires a wait beyond the automatic recovery range. Reconnection stopped for this run; saved sign-in information is retained.'],
  ['已切换为手动登录，自动重连已停止；保存的登录信息未删除', 'Manual sign-in was selected and automatic reconnection stopped. Saved sign-in information was not deleted.'],
  ['Steam 网页会话已失效，正在自动恢复；任务保持暂停', 'The Steam web session expired and is being restored automatically. Tasks remain paused.'],
  ['Steam 会话已自动恢复；请手动继续暂停的任务', 'The Steam session was restored automatically. Resume paused tasks manually.'],
  ['Steam 会话已自动恢复，原任务仍保持暂停，请手动继续', 'The Steam session was restored automatically. The original task remains paused; resume it manually.'],
  ['Steam 自动登录令牌已失效，请重新登录；原任务保持暂停', 'The automatic Steam sign-in token expired. Sign in again; the original task remains paused.'],
  ['Steam 会话恢复暂时失败，将稍后重试；原任务保持暂停', 'Steam session recovery is temporarily unavailable and will retry later. The original task remains paused.'],
  ['Steam 会话准备失败，尚未发送留言；任务已暂停，请稍后继续', 'Steam session preparation failed. No comment was submitted; the task is paused. Resume it later.'],
  ['Steam 会话准备未完成，任务已暂停；未发送对象仍保留，请稍后继续', 'Steam session preparation is incomplete. The task is paused and pending recipients are retained. Resume it later.'],
  ['Steam 会话需要更新，尚未提交留言，请稍后继续原任务', 'The Steam session needs renewal. No comment was submitted; resume the original task later.'],
  ['暂时无法核验 Steam 登录状态，请稍后重试', 'The Steam sign-in state could not be verified temporarily. Try again later.'],
  ['Steam 拒绝了本次请求（HTTP 403），可能是访问或频率限制；尚未确认登录失效，请稍后再试', 'Steam denied this request (HTTP 403), possibly due to access or rate restrictions. Sign-in expiry is not confirmed. Try again later.'],
  ['Steam 返回JSON 拒绝（HTTP 403）；尚未确认登录失效或具体限制原因，请稍后再试', 'Steam returned a JSON refusal (HTTP 403). Sign-in expiry and the specific restriction are not confirmed. Try again later.'],
  ['Steam 返回HTML 拒绝（HTTP 403）；尚未确认登录失效或具体限制原因，请稍后再试', 'Steam returned an HTML refusal (HTTP 403). Sign-in expiry and the specific restriction are not confirmed. Try again later.'],
  ['Steam 返回验证页面拒绝（HTTP 403）；尚未确认登录失效或具体限制原因，请稍后再试', 'Steam returned a verification-page refusal (HTTP 403). Sign-in expiry and the specific restriction are not confirmed. Try again later.'],
  ['Steam 返回访问拒绝（HTTP 403）；尚未确认登录失效或具体限制原因，请稍后再试', 'Steam returned an access refusal (HTTP 403). Sign-in expiry and the specific restriction are not confirmed. Try again later.'],
  ['Steam 登录会话已更新，旧请求结果待核对，请继续原任务', 'The Steam sign-in session changed. The old request result needs review; continue the original task.'],
  ['任务分页参数无效', 'Invalid task pagination parameters.'],
  ['任务状态筛选无效', 'Invalid task status filter.'],
  ['这个批次不属于当前账号', 'This batch does not belong to the current account.'],
  ['请先切换到任务所属账号', 'Switch to the account that owns this task first.'],
  ['当前账号仍有留言请求正在结束，请稍后再创建批次', 'A comment request for this account is still settling. Wait before creating a new batch.'],
  ['留言队列已关闭', 'The comment queue is closed.'],
  ['请先暂停检查再修改间隔', 'Pause the check before changing its interval.'],
  ['账号正在切换，请稍候', 'The account is being switched. Please wait.'],
  ['无法准备 Steam 艺术作品会话，请确认网络后重新登录', 'The Steam artwork session could not be prepared. Check your connection and sign in again.'],
  ['账号或登录会话已变更，请重新打开艺术作品工具', 'The account or login session changed. Open the artwork tool again.'],
  ['艺术作品工具暂时不可用，请重新打开软件', 'The artwork tool is unavailable. Restart the app.'],
  ['更新设置无效，请使用不含账号密码或参数的 HTTPS 代理前缀（最多 5 条）', 'Invalid update settings. Use up to 5 HTTPS proxy prefixes without credentials or query parameters.'],
  ['无法打开未知工具来源', 'Cannot open an unknown tool source.'],
  ['好友同步数据无效，已保留原列表', 'The friend snapshot is invalid. The previous list has been preserved.'],
  ['同步账号不存在', 'The account being synced was not found.'],
  ['已跳过：该用户已不在当前好友列表中，未发送留言', 'Skipped: this user is no longer in the current friends list. No comment was sent.'],
  ['留言内容不能为空', 'Enter a comment before continuing.'],
  ['发送间隔无效', 'The sending interval is invalid.'],
  ['请至少选择一位好友', 'Select at least one friend.'],
  ['检查任务不存在', 'The eligibility check task was not found.'],
  ['账号切换或会话中断，检查已暂停，请手动继续', 'The account changed or the session was interrupted. The check is paused; resume it manually.'],
  ['检查过程中账号切换或会话中断，无法确认留言权限', 'The account changed or the session was interrupted during the check. Comment eligibility could not be confirmed.'],
  ['应用正在退出', 'The application is shutting down.'],
  ['请先切换到要检查的账号', 'Switch to the account you want to check first.'],
  ['检查前必须登录对应 Steam 账号', 'Sign in to the corresponding Steam account before checking.'],
  ['该用户已不在当前同步的好友列表中', 'This user is no longer in the current synced friends list.'],
  ['留言权限检查遇到会话、网络或请求错误，已标记为未知并暂停；请稍后手动继续', 'The eligibility check encountered a session, network, or request error. The result is marked unknown and the task is paused; resume it manually later.'],
  ['目标 SteamID 无效，无法检查', 'The target SteamID is invalid and cannot be checked.'],
  ['未找到唯一的目标评论区；资料可能私密或页面结构已变化', 'A unique comment section for the target was not found. The profile may be private or the page structure may have changed.'],
  ['目标评论区当前不可见，无法确定留言权限', 'The target comment section is currently hidden. Comment eligibility could not be determined.'],
  ['页面当前提供留言入口；不保证实际发送成功', 'The page currently offers a comment form. This does not guarantee that a comment will be sent successfully.'],
  ['未找到启用的留言输入框和提交入口，暂无法确定权限', 'An enabled comment field and submit control were not found. Eligibility could not be determined.'],
  ['页面明确提示已关闭或禁用评论', 'The page explicitly states that comments are closed or disabled.'],
  ['页面明确提示当前仅允许好友评论', 'The page explicitly states that only friends can currently comment.'],
  ['页面明确提示当前账号被目标屏蔽', 'The page explicitly states that the target has blocked the current account.'],
  ['页面明确提示当前账号没有留言权限', 'The page explicitly states that the current account is not permitted to comment.'],
  ['不支持的界面语言', 'This interface language is not supported.'],
  ['账号不存在', 'The account was not found.'],
  ['已保存的登录令牌无法由当前 Windows 用户解密，请重新登录', 'The saved login token cannot be decrypted by the current Windows user. Sign in again.'],
  ['黑名单状态无效', 'The blacklist state is invalid.'],
  ['检查间隔无效', 'The checking interval is invalid.'],
  ['当前账号已有未完成检查，请先继续或取消', 'This account already has an unfinished check. Resume or cancel it first.'],
  ['这个检查任务不能继续', 'This check task cannot be resumed.'],
  ['检查结果无效', 'The check result is invalid.'],
  ['这个账号下已经有同名分组', 'A group with this name already exists for this account.'],
  ['分组不存在', 'The group was not found.'],
  ['只能给当前账号已同步的好友分组', 'Only synced friends of the current account can be assigned to groups.'],
  ['分组不属于当前账号', 'The group does not belong to the current account.'],
  ['这个批次不能继续执行', 'This batch cannot be resumed.'],
  ['这个批次不能暂停', 'This batch cannot be paused.'],
  ['用户取消', 'Cancelled by the user.'],
  ['发送任务不存在', 'The delivery task was not found.'],
  ['系统安全存储当前不可用，无法保存自动登录令牌', 'System secure storage is unavailable. An automatic sign-in token cannot be saved.'],
  ['好友 Steam ID 无效', 'The friend Steam ID is invalid.'],
  ['只能处理当前账号已同步的好友', 'Only synced friends of the current account can be processed.'],
  ['应用已重启，请手动继续检查', 'The application restarted. Resume the check manually.'],
  ['批次不存在', 'The batch was not found.'],
  ['应用在请求过程中退出；为避免重复留言，未自动重发', 'The application exited during the request. It was not retried automatically to avoid duplicate comments.'],
  ['分组名称不能为空', 'Enter a group name.'],
  ['数据正在导出，请完成后再退出。', 'Please wait for the data export to finish before closing.'],
  ['请先取消这个账号的未完成批次', 'Cancel this account\'s unfinished batch first.'],
  ['无法打开数据目录，请根据界面路径手动打开', 'The data folder could not be opened. Open it manually using the path shown in the interface.'],
  ['数据导出正在进行中', 'A data export is already in progress.'],
  ['导出数据（不含登录令牌）', 'Export data (no login tokens)'],
  ['请选择数据目录之外的位置，不能覆盖当前数据库', 'Choose a location outside the data folder. The current database cannot be overwritten.'],
  ['拒绝未知页面的请求', 'The request from an unknown page was rejected.'],
  ['发生未知错误', 'An unexpected error occurred.'],
  ['Steam 未返回完整的 Community 会话 Cookie', 'Steam did not return the complete Community session cookies.'],
  ['Steam Community 会话已失效', 'The Steam Community session has expired.'],
  ['Steam 好友资料接口返回了无法识别的数据', 'The Steam friend profile endpoint returned unrecognized data.'],
  ['目标 SteamID 无效', 'The target SteamID is invalid.'],
  ['资料页面请求失败，暂时无法确定留言权限', 'The profile page request failed. Comment eligibility could not be determined.'],
  ['资料页面请求失败，检查已暂停，请稍后重试', 'The profile page request failed. The check is paused; try again later.'],
  ['页面权限提示与留言入口不一致，暂无法确认', 'The page permission notice conflicts with the comment form. Eligibility could not be confirmed.'],
  ['Steam 好友页面重定向到了不受信任的地址', 'The Steam friends page redirected to an untrusted address.'],
  ['Steam 请求触发频率限制（HTTP 429），请稍后再试', 'Steam rate-limited the request (HTTP 429). Try again later.'],
  ['发送前必须登录对应 Steam 账号', 'Sign in to the corresponding Steam account before sending.'],
  ['当前账号已有未完成批次，请先完成或取消', 'This account already has an unfinished batch. Complete or cancel it first.'],
  ['收件人必须是当前账号已同步的好友', 'Recipients must be synced friends of the current account.'],
  ['收件人中包含当前账号黑名单好友，请先移除', 'The recipients include blacklisted friends of this account. Remove them from the selection first.'],
  ['恢复批次前必须登录对应 Steam 账号', 'Sign in to the corresponding Steam account before resuming the batch.'],
  ['Steam 会话失效，留言批次已暂停', 'The Steam session expired. The comment batch is paused.'],
  ['已跳过：好友已加入当前账号黑名单，未发送留言', 'Skipped: the friend was added to this account\'s blacklist. No comment was sent.'],
  ['检测到会话、网络或频率问题，批次已暂停', 'A session, network, or rate-limit issue was detected. The batch is paused.'],
  ['队列异常中断，发送结果待核对；不会自动重发', 'The queue was interrupted unexpectedly. Verify the delivery result; it will not be retried automatically.'],
  ['正在恢复 Steam 会话', 'Restoring the Steam session'],
  ['没有可用的自动登录令牌，请重新登录', 'No automatic sign-in token is available. Sign in again.'],
  ['已自动登录', 'Signed in automatically'],
  ['自动登录失败，请重新登录', 'Automatic sign-in failed. Sign in again.'],
  ['Steam 未返回二维码登录地址', 'Steam did not return a QR sign-in URL.'],
  ['请输入 Steam 登录名和密码', 'Enter your Steam account name and password.'],
  ['登录请求已失效，请重新开始', 'The sign-in request has expired. Start again.'],
  ['请输入 Steam Guard 验证码', 'Enter your Steam Guard code.'],
  ['Steam 未返回完整好友资料', 'Steam did not return complete friend profile details.'],
  ['账号或登录会话已变更，本次好友同步已取消', 'The account or sign-in session changed. This friend sync was cancelled.'],
  ['该好友在当前账号黑名单中，已阻止留言', 'This friend is on the current account\'s blacklist. The comment was blocked.'],
  ['该用户不在当前账号已同步的好友列表中', 'This user is not in the current account\'s synced friends list.'],
  ['账号、会话或好友关系已变更，本次检查结果已取消', 'The account, session, or friend relationship changed. This check result was discarded.'],
  ['Steam 登录确认超时，请重新生成二维码', 'Steam sign-in confirmation timed out. Generate a new QR code.'],
  ['Windows 安全存储不可用，本次会话不会自动登录', 'Windows secure storage is unavailable. This session will not be restored automatically.'],
  ['Steam 会话已过期，请重新登录', 'The Steam session has expired. Sign in again.'],
  ['请先切换到这个 Steam 账号', 'Switch to this Steam account first.'],
  ['当前 Steam 账号尚未登录', 'The current Steam account is not signed in.']
])

export function localizeMessage(message: string, language: 'zh-CN' | 'en'): string {
  if (language === 'zh-CN') return message
  const translated = messages.get(message)
  if (translated !== undefined) return translated

  let match = /^已跳过（未发送）：([\s\S]*)$/.exec(message)
  if (match) return `Skipped (not sent): ${localizeMessage(match[1]!, language)}`
  match = /^([\s\S]* \(SteamID: 7656119\d{10}\))：([\s\S]*)$/.exec(message)
  if (match) return `${match[1]}: ${localizeMessage(match[2]!, language)}`
  match = /^([\s\S]+)；尚未提交留言，当前好友保留待发$/.exec(message)
  if (match) return `${localizeMessage(match[1]!, language)}. No comment was submitted; this recipient stays pending.`
  match = /^留言前检查未通过：([\s\S]+)；尚未提交留言$/.exec(message)
  if (match) return `The pre-send check did not pass: ${localizeMessage(match[1]!, language)} No comment was submitted.`
  match = /^Steam 拒绝响应，但发送结果待核对；为防重复不会自动重发。([\s\S]*)$/.exec(message)
  if (match) return `Steam returned a refusal, but the delivery result needs review. It will not be resent automatically to prevent duplicates. ${localizeMessage(match[1]!, language)}`.trimEnd()
  match = /^(Steam 返回(?:JSON 拒绝|HTML 拒绝|验证页面拒绝|访问拒绝)（HTTP 403）；尚未确认登录失效或具体限制原因，请稍后再试)。Steam 原因：([\s\S]*)$/.exec(message)
  if (match) return `${localizeMessage(match[1]!, language)} Steam reason: ${match[2]}`
  match = /^留言请求持续被拒绝（HTTP 403），已停止自动重试。当前对象和剩余好友保留待发；尚不能确定是好友权限、账号限制或网络拦截，请处理原因后再手动继续。([\s\S]*)$/.exec(message)
  if (match) return `Comment access remains denied (HTTP 403). Automatic retries stopped. The current and remaining recipients stay pending. Friend permissions, account restrictions, and network filtering cannot yet be distinguished. Resolve the cause before resuming manually. ${localizeMessage(match[1]!, language)}`
  match = /^恢复前的登录核验未通过，尚未提交新留言。([\s\S]*)$/.exec(message)
  if (match) return `The sign-in check before recovery did not pass. No new comment was submitted. ${localizeMessage(match[1]!, language)}`
  match = /^HTTP 403 冷却时间超出自动恢复范围，请等待后手动继续。([\s\S]*)$/.exec(message)
  if (match) return `The HTTP 403 cooldown is too long for automatic recovery. Wait before resuming manually. ${localizeMessage(match[1]!, language)}`
  match = /^HTTP 403 冷却尚未结束，最早可再试：([^；]+)；手动继续、关闭自动重试或重启不会缩短冷却时间$/.exec(message)
  if (match) return `The HTTP 403 cooldown has not ended. Earliest retry: ${match[1]}. Manual resume, disabling retries, or restarting will not shorten this cooldown.`
  match = /^Steam 会话准备失败，尚未提交留言。原因：([\s\S]*)$/.exec(message)
  if (match) return `Steam session preparation failed. No comment was submitted. Reason: ${localizeMessage(match[1]!, language)}`
  match = /^连续自动恢复已达 (\d+) 次，请检查原因后手动继续。([\s\S]*)$/.exec(message)
  if (match) return `The limit of ${match[1]} consecutive automatic retries was reached. Review the reason before resuming manually. ${localizeMessage(match[2]!, language)}`
  match = /^服务器要求的等待时间超出自动恢复范围，请稍后手动继续。([\s\S]*)$/.exec(message)
  if (match) return `The server cooldown is too long for automatic recovery. Resume manually later. ${localizeMessage(match[1]!, language)}`
  match = /^Steam 登录已失效或退出，请重新登录后手动继续。([\s\S]*)$/.exec(message)
  if (match) return `Steam sign-in expired or ended. Sign in again and resume manually. ${localizeMessage(match[1]!, language)}`
  match = /^应用已重启，任务保持暂停，请手动继续。上次停止：([\s\S]*)$/.exec(message)
  if (match) return `The app restarted. The task remains paused; resume it manually. Previous stop: ${localizeMessage(match[1]!, language)}`
  match = /^留言最多 (\d+) 个字符$/.exec(message)
  if (match) return `Comments can contain at most ${match[1]} characters.`
  match = /^为 ([\s\S]*) 生成的留言超过 (\d+) 个字符$/.exec(message)
  if (match) return `The comment generated for ${match[1]} exceeds ${match[2]} characters.`
  match = /^分组名称最多 (\d+) 个字符$/.exec(message)
  if (match) return `Group names can contain at most ${match[1]} characters.`
  match = /^已同步 (\d+) 位好友及资料$/.exec(message)
  if (match) return `Synced ${match[1]} friends and their profile details.`
  match = /^好友列表已更新（(\d+) 位），但 (\d+) 位资料暂未刷新，已保留缓存或 SteamID。原因：([\s\S]*)$/.exec(message)
  if (match) {
    return `Updated the friends list (${match[1]} friends), but ${match[2]} profiles could not be refreshed. Cached details or SteamIDs were retained. Reason: ${localizeMessage(match[3]!, language)}`
  }
  match = /^好友同步失败：([\s\S]*)$/.exec(message)
  if (match) return `Friend sync failed: ${localizeMessage(match[1]!, language)}`
  match = /^表情同步失败：([\s\S]*)$/.exec(message)
  if (match) return `Emoticon sync failed: ${localizeMessage(match[1]!, language)}`
  match = /^留言批次已结束：成功 (\d+)，失败或待核对 (\d+)$/.exec(message)
  if (match) return `Comment batch finished: ${match[1]} succeeded, ${match[2]} failed or need verification.`
  match = /^留言队列已停止：([\s\S]*)$/.exec(message)
  if (match) return `The comment queue stopped: ${localizeMessage(match[1]!, language)}`
  match = /^([\s\S]*)：(发送结果待核对，不会自动重发|留言失败)。([\s\S]*)$/.exec(message)
  if (match) {
    const result = match[2] === '留言失败'
      ? 'Comment failed.' : 'Verify the delivery result; it will not be retried automatically.'
    return `${match[1]}: ${result} ${localizeMessage(match[3]!, language)}`
  }

  return message
}
