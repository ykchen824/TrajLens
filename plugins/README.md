# TrajLens 外部插件开发指南

TrajLens 的核心工作台专注于**确定性、离线的人工轨迹审查**，所有 AI 能力均以插件形式挂载。通过「添加插件 → 新建插件 / 导入本地 .py」安装的文件默认保存在 [用户数据目录](../README.md#1-web-工作台无需-node零依赖-python)的 `plugins/` 子目录。也可以把开发中的插件放入 `<repo>/plugins/`，然后点击 **重新扫描**。

## 快速开始

1. 复制 `example_keyword_auditor.py.template` 为 `my_auditor.py`（去掉 `.template` 后缀，文件名不要以 `_` 开头），或在 **插件 → 添加插件 → 新建插件** 中直接编辑模板并点击 **校验并安装**。
2. 安装前会进行 AST 语法预检与导入加载验证；同名冲突默认返回 409（可勾选覆盖），加载失败会自动回滚文件。
3. 安装成功后：
   - 若声明了 `ui_slots.inspector_tabs`，对应视图会出现在右侧审查抽屉的 **插件页签**（带专属圆点，可从下拉箭头切换）。
   - 若声明了 `ui_slots.settings_tabs`，对应设置项会出现在 **设置 → 插件设置** 分组下（停用插件后自动隐藏）。
   - 若声明了 `capabilities: ["inspect"]` 或 `ui_slots.has_custom_action: true`，可在 **插件工作台 → 运行** 直接对任意目标轨迹执行。

## 插件接口约定

继承 `trajlens.TrajLensPlugin` 并声明 `manifest = PluginManifest(...)`，实现 `execute(self, action, ctx, payload) -> dict`。
- `default_action`：宿主在「运行」页执行插件时默认调用的动作名（缺省回退到 `capabilities[0]` 或 `"inspect"`）。
- `ui_slots.primary_action`：主执行动作（优先于 `default_action` 的界面快捷入口标注）；外部插件透传 `payload`（含运行页 JSON 参数与 `peer_id` 等上下文）。
- `permissions`：声明所需网络端点、文件读写、环境变量与宿主进程权限，展示在插件「概览」页供安装后核查（宿主为进程内运行，非系统级沙箱）。
- `requires_ai=False`：纯本地确定性插件，即使开启“纯人工模式”仍可运行。
- `requires_ai=True`：AI 辅助插件，开启“纯人工模式”时停用其 AI 动作与 UI 页签；若 `ui_slots.offline_actions` 显式声明了离线动作（如 `behavioral_diff` 的 `"compare"`），纯人工模式下仍允许执行该离线动作（`use_llm=True` 除外）。
