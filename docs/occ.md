# occ — OpenChamber 终端启动器

集成于 `agy-gate` 的零依赖终端管理面板与启动器，用于在命令行统一启停 OpenChamber、切换引擎入口、管理组件升级/回滚，以及完成一行环境配置与 Google 配额授权。

## 用法

```text
occ                  打开交互式终端菜单
occ setup            一键配置分流网关、agy-quota 扩展与 OpenChamber MCP
occ sync [--check]   检查或从 GitHub 同步最新代码并刷新环境配置
occ --help           查看说明
```

主菜单项（精简为 6 项，常用控制集中到二级菜单）：

| 选项 | 说明 |
|---|---|
| `启动服务` / `服务控制` | 已停止时直接启动本地 OpenChamber；运行中或状态未知时展开重启/停止子菜单 |
| `引擎入口` | 在原生 OpenCode 与 `agy-gate` 分流网关间切换（运行中时自动重启生效） |
| `Agy Fast` | 全局开启/关闭（或首次安装）`agy-fast` 加速插件（运行中时自动重启生效） |
| `更新与同步` | 子菜单汇总 GitHub 仓库同步（`agy-gate`）与组件升级/回滚（`opencode` / `openchamber` / `agy-cli`） |
| `配置与授权` | 子菜单汇总 `Agy 用量授权`（OAuth / 检测 / 修复 / 解绑）与 `一键配置`（`setup`） |
| `退出` | 等同于 `q` |

按键：`↑` `↓`（或 `j` `k`）移动，`Enter` 执行，`q` / `Esc` / `Ctrl-C` 退出；子列表按 `Esc` 返回上一层。非交互管道环境下自动打印文本状态后退出。

## 升级与回滚

- **OpenCode**（`@opencode/cli`）：从 npm packument 获取最近 5 个稳定版并附带当前与可回滚版本；调用 `opencode upgrade <版本>`（Windows 上会自动补充 Git `bin` 到子进程 `PATH`，规避官方 issue #50886 缺失 `bash` 问题）。
- **OpenChamber**（`@openchamber/web`）：调用 `npm install -g @openchamber/web@<版本>`。
- **Agy CLI**（`agy-cli`）：调用本地 `agy update`。
- **回滚记录**：保存在 `~/.config/agy-gate/occ-state.json`（不污染代码仓库工作区），删除该文件即可清空历史。
