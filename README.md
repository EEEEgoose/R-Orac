# R-orca · M5

RayNeo iO 的双端 Rapp 应用，包名 `com.orca.rorca`，版本 `0.3.0+6`。手机 Host 直接连接局域网内运行的 Orca，手机与眼镜共享当前助手的主会话订阅。眼镜通过 `audioCapture` 采集本地麦克风音频，经手机重采样为 16 kHz 单声道 PCM16LE，通过现有 Orca 加密连接交给配对 Mac 的本地听写模型转写，再在镜上逐页确认发送。手机仅用于连接和选择助手。

**验证进度**　本版本（`0.3.0+6`）已在物理 RayNeo iO 眼镜上完成「眼镜采音 → Mac 本地 Whisper 转写 → 15 秒自动截断 → 镜上预览重说 → 确认发送 → 收到 Ray bot 回复」、纯黑待机与旋钮唤醒、以及手机「镜上待机」（`15 秒 / 30 秒 / 60 秒 / 关闭`）真机验证；物理眼镜多页 `1 / 2` 翻页渲染待后续补测。

## 构建

使用 Node.js 22.18+ 或 24.11+ 和有权读取 `@rayneo/rapp-pack` 的 npm 环境。在含本文件的目录中运行。

```sh
npm ci
npm test
npm run check
npm run lint
npm run build
npx --no-install rapp verify build/ROrca.rpk --json
```

电脑有多个网卡或运行 Orca 的主机与构建机不同，请在上述构建命令前设置环境变量 `RORCA_HOST` 为 Orca 所在电脑的局域网 IPv4。默认使用本机首个有 IPv4 的 en 系列网卡。电脑地址变化后重新构建并推送。当前版本仅接受该地址的 Orca 局域网手机邀请。

`prepare.mjs` 在检查、构建和启动开发服务前从 [清单模板](manifest.template.json) 生成本机 `manifest.json`，并将 [协议客户端](transport/client.ts) 打包到 `src/transport.js`。修改 `transport/` 时运行 `npm run generate`。生成的本机文件及开发包不纳入版本库。

## 配对与使用

1. 启动电脑上的 Orca。开发部署时运行 `npm run dev -- --port 17891 --no-simulator`，手机 DevTool 在「工程热更新」扫描工程码。
2. 打开手机 R-orca，点「扫码连接」，扫描 Orca 的局域网手机配对码。也可在「输入配对码」粘贴完整链接。官方手机码和 DevTool 工程码用途不同。
3. 点选一个可用助手，核对选中标记后点「确认绑定」。主会话订阅就绪后，手机显示「已就绪」。未连接眼镜时手机可独立完成设置。
4. 眼镜默认纯黑待机，旋转或单击唤醒，查看助手名称和状态。在助手主页选择「语音」后可持续说话，点击「说完了」结束转写（内置 5 分钟防忘关麦安全兜底；首块 250 ms 音频上传前若偶发采集服务不可用会静默重试一次）。核对终稿后在末页选择「发送」，这会向所选助手的真实主会话提交消息。单击「收起」可随时手动回到纯黑待机。手机「更换助手」支持取消，确认后镜上同步更新。
5. 「连接管理」支持设置「镜上待机」（`15 秒`、`30 秒`（默认）、`60 秒` 或 `关闭`；录音与等待回复期间不自动待机，选「关闭」时打开/恢复直达主页但仍保留手动「收起」），并支持主动断开、重连与二次确认的「忘记配对」。在电脑 Orca 撤销设备授权后，手机会要求重新配对。

## 眼镜交互

- 只允许真实眼镜麦克风拾音（优先 `microphone.beam`），不自动切换至手机。经 `audioCapture` 以 JSON 取得 48 kHz/16 kHz PCM16，在手机转为 16 kHz 单声道 PCM16LE 分块发给已配对 Mac 的 Orca 本地就绪听写模型（仅校验 `provider === 'local'` 且 `status === 'ready'`，不自动切云端）。
- `DICTATION_DISABLED` / `LOCAL_MODEL_REQUIRED` / `MODEL_NOT_READY` 表示电脑 Orca 听写未开或未选好本地模型；`SOURCE_UNAVAILABLE` 表示当前无可用眼镜麦克风；`CHUNK_FAILED` / `AUDIO_GAP` / `TIMEOUT` 表示上传或转写中断。应用不保存原始录音或未确认草稿。
- 识别完成只进入预览。单页可取消、重说、发送。长稿在末页才显示发送，左右旋转选择动作，单击执行。
- 等待页区分提交中、已受理、失败与结果未明。回执丢失时仅按操作身份核对，禁止自动补发。无法确认时请在 Orca 里核对主会话。
- 待机收到新完整回复时显示 4 秒提醒，单击可读。阅读期间新回复不会改动当前页。末页可追问，返回主页后可读最新回复。
- 眼镜隐藏、断线或切换助手时放弃未提交的草稿。已经提交的操作不会因页面恢复而再次提交。

## 实现与验证

- [应用入口](src/main.ts) 分别启动两个 flexible 场景。[共享会话](src/session.ts) 在首个场景挂载时恢复一次，最后一个场景释放时才关闭连接。
- [助手绑定](src/binding.ts) 核对宿主公钥、Bot ID 和 Home Chat。使用正式应用自己的存储键 `rorca.direct.v1`（及待机设置键 `rorca.standby.v1`），忽略旧桥接和独立验证包的配对信息。
- [主会话](src/home.ts) 按条目身份和版本合并文本。手机只显示连接与选择所需的信息。本版声明扫码和语音需要的相机、麦克风权限。
- [手机场景](src/PhoneScene.ts) 使用 Orca 的内置形象、表情或上传头像。读取不到头像时显示名称首字。自定义服饰叠层尚未实现。
- [眼镜场景](src/GlassesScene.ts) 使用 540×220 单绿 HUD。[对话流程](src/conversation.ts)控制分页和提醒，[语音模块](src/speech.ts)按会话处理自动结束与取消。
- 上游协议代码和内置头像来自 [Orca v1.4.304](https://github.com/stablyai/orca/tree/v1.4.304)，本地听写 RPC 与语音实测基线为 Orca 1.4.310、Rapp Pack 1.0.0。许可见 [Orca](transport/LICENSE.Orca) 和 [TweetNaCl](transport/LICENSE.TweetNaCl)。
