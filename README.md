# 公考练习台

在自己的电脑上练习行测试卷：在线选卷、每五题录入答案、判题、保存进度、记录反思和蒙题。无需 Codex、API Key 或付费会员。AI 知识卡复盘为可选功能。

[下载最新运行包 ZIP](https://github.com/JosephDong/kaogong-practice/releases/latest/download/kaogong-practice.zip) · [所有版本](https://github.com/JosephDong/kaogong-practice/releases)

## 下载后怎么用

需要安装 **Python 3.8 或更新版本**和现代浏览器。没有 Python 时，先从 [Python 官网](https://www.python.org/downloads/)安装，Windows 安装时启用 Python Launcher 或加入 PATH。平台只使用 Python 标准库，不需要 `pip install`、Node.js、Git 或编译前端。

1. 下载 ZIP，先完整解压到自己的文件夹。
2. **Windows**：双击根目录的 `start.cmd`。
3. **macOS / Linux**：在解压后的目录执行 `python3 start.py`。
4. 浏览器会打开 `http://127.0.0.1:25137/exam.html`。保留启动窗口；关闭窗口会停止本机服务。

如果浏览器没有自动打开，手动访问上述地址。命令行可使用 `python start.py --no-browser`（macOS / Linux 用 `python3`）；端口被其他服务占用时使用 `python start.py --port 25138`，随后访问新端口。

**题目和题图需要联网读取上游 GitHub 题库。** 下载包包含完整平台程序，不包含离线题库；网络无法访问题库时，新试卷可能加载失败，已保存的交卷报告和反思仍可在“练习记录”中查看。请通过本机服务打开，不要直接双击 `exam.html`，也不要用 `python -m http.server` 代替本项目服务。

## 使用功能

- 选择地区、年份、卷型，打开整套行测试卷。
- 每五题录入答案：单选连输字母，Enter 到下一组；跳题用 `-`。含不定项的组按提示用空格分题。
- 未答完时点击“保存进度”，看到保存到本机文件的提示后可关页、关机；回来从“练习记录 → 未完成的试卷”继续。
- 同一套卷可多次提交，每次答卷和反思分别保存；也可查看以前的报告。
- 每题可标记“这题是蒙的”。交卷前随保存进度或交卷保存，交卷后修改即时保存；报告按模块统计并可筛选蒙题。
- 反思框中 Enter 保存，Shift+Enter 换行；输入法确认选词不会触发保存。
- 正确率与考试得分分别显示。没有可靠分值方案时总分显示“待配置”，机构方案注明“参考估分”。

## 记录只保存在你自己的电脑

发布包不包含开发者的答卷、反思、草稿、知识卡、索引或日志，也不包含个人备考文档和原仓库历史。首次打开是一套空白档案。

每个人使用后生成自己的 `公考练习台/records/`，浏览器也会暂存未交卷作答。此目录默认被 Git 忽略。请点“保存进度”后再关机；升级前备份整个 `records` 目录，并在新版本中放回同一位置。更新包不会自动导入你的旧记录。

本机服务只监听 `127.0.0.1`，不需要登录 GitHub，也不会将答卷上传到本项目仓库。读取题目和题图会连接其上游来源。

## Windows 可选：登录后自动启动

在解压目录运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\公考练习台\install-startup.ps1
```

为当前用户安装启动项和桌面 `Gongkao Practice` 快捷方式，不需要管理员权限。自动启动不弹出浏览器；双击快捷方式会检查服务并打开页面。安装后可关闭本次前台启动窗口，后续从桌面快捷方式启动。末尾加 `-Remove` 可移除这两个快捷方式。移动文件夹或改用新版本后，重新运行安装脚本以更新路径。

## 题库与评分扩展

题库来自 [WenHi Huang / ProfessorZhi 的 gwy-zhenti](https://github.com/ProfessorZhi/gwy-zhenti)，按需在内存读取。题目、题图、参考答案和解析由上游维护，其使用条件和来源以[上游说明](https://github.com/ProfessorZhi/gwy-zhenti/blob/main/docs/SOURCES.md)为准；本项目不将其完整题库打包分发。

- `公考练习台/dist/bank-supplements.json`：补录试题及不同题源版本的入口，默认没有补录题。格式见 [题库扩展模块](公考练习台/dist/bank-extension.mjs)。
- `公考练习台/dist/scoring-profiles.json`：按试卷来源路径配置模块每题分值或题号范围分值。需注明来源；每题均需有分值，合计必须与满分一致。同卷可有多个方案，报告中可切换。机构方案使用 `kind: "estimate"`；有可核验官方分值依据时才使用 `kind: "official"`。
- 分值方案以 `paperPath` 精确匹配卷型、年份和来源版本。待核题显示得分区间，不通过缩小满分重新折算。参考答案或估分均不等同于官方考试成绩。

## 可选：Codex 复盘插件

仓库附带 `plugins/kaogong-workbench` 和本地插件市场 `.agents/plugins/marketplace.json`。在 Codex 中添加解压目录的本地插件市场并安装插件后，可手动调用 `$kaogong-review 分析我的公考错题`。普通做题不依赖插件；启用 AI 复盘时，模型会读取本次待复盘的记录。

也可在解压目录运行下面的脚本，准备最多12条新增或修改过的错题、反思或蒙题记录：

```powershell
python plugins/kaogong-workbench/skills/kaogong-review/scripts/incremental.py
```

只有知识卡或暂存结论写回成功后才确认处理进度。AI 复盘需要自行提供模型工具；需要运行定向取题脚本时另需 Node.js 18 或更新版本。技能详情见 [SKILL.md](plugins/kaogong-workbench/skills/kaogong-review/SKILL.md)。

## 开发验证

```text
python -m unittest discover -s 公考练习台/tests -p "test_*.py"
node --test 公考练习台/tests/exam-progress.test.mjs 公考练习台/tests/exam-scoring.test.mjs
```

浏览器集成检查：`python 公考练习台/tests/browser_smoke.py`，默认使用 Windows Edge，也可设置 `EXAM_TEST_BROWSER` 指向 Chromium 浏览器。测试使用临时的虚构题目与档案，不读写真实练习记录。
