# R-orca

R-orca 是雷鸟 RayNeo iO 智能眼镜的 Rapp 应用（应用 ID `com.orca.rorca`），配合手机 Host 和本机 Mac WSS 桥接使用。它把桌面 Orca 的 Agent 状态带到眼镜和手机上，让用户在离开电脑屏幕时仍能查看进展、审批和发送简短指令。

> 本仓库只包含 Rapp 应用 `ROrca/`。Mac 端桥接服务、设计文档和本地验证材料不在本仓库中，需要单独准备。

## 功能

- 眼镜端轻量状态提醒与活跃工作区巡检，默认黑屏，内容无变化不刷新
- 通过眼镜旋钮完成快捷审批、预设回复和发送确认
- 按需开启的头部 IMU 手势：点头确认，摇头取消
- 手机端配对、连接状态诊断、完整回复阅读、自由文本输入和预设快捷词管理
- 语音指令录入，终稿先确认再发送
- 手机端完成眼镜手势开关与分步轴向校准

## 目录

```text
ROrca/
  src/
    main.ts             # 场景入口
    GlassesScene.ts     # 540×220 单绿 HUD
    PhoneScene.ts       # 手机控制台
    bridgeStore.ts      # 桥接配对、连接、重连与状态
    protocol.ts         # 桥接协议类型与解析
    gestureDetector.ts  # 旋钮/输入手势
    headGestures.ts     # IMU 点头/摇头识别与校准
    speech.ts           # 语音能力与识别流程
  manifest.json         # 应用清单、场景与权限
  res/                  # 图标、字符串与资源
```

## 环境

- Node.js `22.18+` 或 `24.11+`
- Rapp Pack `@rayneo/rapp-pack` `1.0.0`
- 手机 Host + 雷鸟 RayNeo iO 眼镜
- 本机 Orca 与兼容的 R-orca Mac 桥接服务（不在本仓库）

## 构建

在 `ROrca/` 目录执行：

```bash
npm install
npm run check
npm run lint
npm run build
```

构建产物为 `build/ROrca.rpk`，使用本机开发签名。送审构建需要额外的发布签名配置，不在日常开发流程中执行。

## 运行

```bash
npm run dev -- --port 17891
```

然后在手机 DevTool 中扫描工程二维码并部署。应用首次使用需要通过桥接输出的 `rorca://pair?...` 邀请完成配对。配对地址和证书指纹保存在应用本地，认证令牌不写入源码或仓库。

## 权限

`manifest.json` 当前声明：

- `camera`：扫描配对二维码
- `microphone`：语音指令
- `sensors`：眼镜 IMU 头部手势

应用只在实际使用对应功能时请求权限。

## 状态

当前为原型版本 `0.1.0+1`。眼镜端已通过真机部署、界面树读取和旋钮操作验证；手机端配对、全文阅读和预设回复已通过真机验证。语音识别、部分手势组合和长期稳定性仍在验证中。
