# OI Debug 本地客户端

一个只在 `127.0.0.1` 上运行的非官方聊天工作台客户端。Python 标准库后端 + 原生网页前端，离线打包静态资源，无需安装第三方运行库，也不需要前端构建步骤。

## 功能一览

- **历史会话**：按原站分组拉取并本地缓存，支持按标题或分组搜索，切换对话保留各自上下文。
- **流式对话**：通过 SSE 接收上游回复，生成过程中可停止、重试（仅支持对话末尾的助手回复重新生成）。
- **Markdown 渲染**：本地 markdown-it 解析，代码块按语言高亮，行内 / 块级数学公式由本地 KaTeX 渲染。
- **推理过程展示**：解析上游推理与工具调用记录，拆分为概要、正文与可折叠的工具节点，参数与执行输出分区展示。
- **图片附件**：支持直接粘贴、拖拽或点击「图片」选择图片；本地按上游协议分片转发，待发附件以卡片预览、可单个移除；历史消息中的图片附件显示缩略图，导出 Markdown 时保留附件链接。
- **导出**：将当前已加载对话导出为 Markdown 文件。
- **草稿与偏好**：草稿可选择跨刷新保存；支持浅色 / 深色 / 跟随系统外观。
- **离线演示**：`--demo` 模式使用内置模拟数据，不访问上游、不消耗额度、不读取真实配置。

## 环境要求

- Python 3.8 或更高版本（仅使用标准库，无 `pip` 依赖）。
- 现代浏览器（Chrome / Edge / Firefox 等）。
- 正式模式需要有效的上游会话 Cookie，见下方「配置」一节。

## 快速开始

在项目目录下启动：

```bash
python client.py --open
```

Windows 若找不到 `python`，可用：

```bat
py -3 client.py --open
```

macOS / Linux：

```bash
python3 client.py --open
```

启动后访问 `http://127.0.0.1:8765`，`Ctrl+C` 停止服务。端口冲突时可临时指定：

```bash
python client.py --port 8767
```

### 离线演示

不连接上游即可体验界面与交互：

```bash
python client.py --demo --open
```

演示模式默认使用 `http://127.0.0.1:8766`，会话数据随进程退出清空。

## 配置

配置文件为与 `client.py` 同目录的 `config.json`，示例见 `config.example.json`：

| 字段 | 说明 |
| --- | --- |
| `cookie` | 上游会话 Cookie，敏感凭证，仅保存在本机。 |
| `model` | 本地默认模型 ID，切换模型只改本地默认值。 |
| `port` | 监听端口，留空或非法时使用默认值 `8765`。 |

> **注意**：`config.json` 包含登录态，已在 `.gitignore` 中排除，切勿提交到仓库或公开分享。清除本机会话不会注销上游账号。

## 本地接口

后端监听回环地址，前端经同源请求访问以下接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/state` | 本地状态与草稿 |
| GET | `/api/quota` | 额度 / 订阅信息 |
| GET | `/api/conversations` | 历史会话列表 |
| GET | `/api/conversations/{id}` | 会话详情与消息 |
| POST | `/api/send` | 发送新消息（携带 `attachment_ids`） |
| GET | `/api/attachments/{id}` | 代理上游附件字节，供页面内图片缩略图加载 |
| POST | `/api/attachments/init` | 提交文件指纹，命中秒传或返回分片参数 |
| PUT | `/api/attachments/uploads/{uploadId}/chunks/{index}` | 上传单个原始分片 |
| POST | `/api/attachments/uploads/{uploadId}/complete` | 合并分片，返回附件编号 |
| DELETE | `/api/attachments/uploads/{uploadId}` | 取消未完成的上传 |
| GET | `/api/stream/{id}` | SSE 流式接收回复 |
| POST | `/api/cancel/{id}` | 停止生成 |
| POST | `/api/conversations/{id}/delete` | 删除会话 |
| GET/POST | `/api/config` | 读取 / 保存本地配置 |

附件限制：单条消息最多 10 个附件，单文件不超过 20MB；分片大小由上游 `init` 返回的 `chunk_size` 决定，本地单分片上限 2MB。

本地服务仅绑定 `127.0.0.1`，同源校验只面向本机浏览器页面，不构成对本机其他进程的身份验证。

## 测试

后端回归测试（不访问上游）：

```bash
python -m unittest discover -s tests -v
```

前端模块单测（需要 Node.js 20+，仅用于开发，日常使用不依赖）：

```bash
node --test tests/frontend.test.mjs
```

## 目录结构

```text
client.py                  启动入口、CLI 参数与演示隔离
启动客户端.bat              Windows 启动脚本
oidclient/
  config.py                配置兼容、校验、加锁与原子写入
  server.py                本地路由、请求约束、静态资源与 SSE 转发
  upstream.py              上游接口固定、HTTP 错误分类与流连接
  history.py               历史页面解析
  demo.py                  离线演示与模拟数据
static/
  index.html               页面骨架
  app.js                   会话 / 生成状态与界面事件
  js/                      API、SSE、渲染与浏览器偏好
  css/                     样式与 KaTeX 字体
  vendor/                  本地保留的第三方脚本与渲染资源
tests/                     Python 回归测试与前端 JS 单测
```

## 隐私与安全

- 服务只监听本机回环地址，不建议放到反向代理或暴露给其他设备。
- Cookie 以明文保存在本机配置中，未接入系统钥匙串；备份配置请妥善保管。
- 客户端不转发反机器人验证凭证，也不模拟浏览器通过验证；若上游要求访问验证、拒绝授权或变更接口，客户端可能无法连接。

## 免责声明

本项目为非官方第三方客户端，与上游站点无隶属关系。项目仅用于学习与个人使用，使用时请遵守上游站点的条款与当地法律法规；模型可用性、接口行为与账号权限以上游实际情况为准。
