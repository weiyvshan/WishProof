# 核心器件由用户拍板（闸门 `core`）

芯片、模组和其他决定方案的器件由用户选，你只给候选和理由。返回里的 `stage` 写着现在是哪一步，每一步交什么、怎么核对都在 `instructions` 里。不支持预检。

## 查器件、下载手册

给候选时就要用。有 `wish_lib`、`wish_datasheet` 工具时直接调用；没有时用命令行：

```bash
wishproof doctor                                              # 确认编辑器已连接
wishproof lib search --key <型号或系列料号> [--size 20]        # 停产的排最后，社区器件默认滤掉；结果为空时 note 说明原因
wishproof lib get    --lcsc C7593,C25744                       # 按 C 编号核对，库里没有的列在 missing
wishproof datasheet  --dir <工程目录> --lcsc C7593             # 下载到 <工程目录>/datasheets/<型号>.pdf
```

- 下载手册前先征得用户同意，一份可能要一两分钟。读手册按页读。
- 下载不到时，报错里写着打开哪个网址、存成什么文件：照原样转告用户，等用户放好文件再继续，不要换别的办法绕过网站的拦截。
- 返回里有 `others` 时，商城上挂着几个版本的手册，引用页码前先看下载的是不是要用的那一版。

## 先挑模块（`stage` 为 `modules`、`choose_module`）

模块是整理、核对并批准过的一项功能（核心芯片加外围），用了它，这块就不用再选芯片、画外围。库里没有批准过的模块，或没有一个合适的，就没有这两步。

- 写 `module_needs` 时照着系统预算，不要为了筛出模块而改需求。预算里这块接着的轨都要写到，包括它转换的上一级。
- 到 `choose_module` 时**停下来**，讲给用户，等用户选定。用户没回答之前不要交。

用了模块以后，每一步的注意事项由程序在用得上的那一步带出来（选型在 `module_parts` 的 `notes`，原理图和布局布线在 `module_notes`，下单和实测的在 `export` 的 `note`）：逐条做到，做不到的告诉用户。

`wish/modules/` 里的副本不能改，改过程序会停下。要改模块里的电路，就不要用这个模块：把 `core` 登记为 `fail`，重新挑时那一块写 `null`，自己选型和画。

## 再给候选（`stage` 为 `candidates`、`choose`）

`limits` 里的电压限值是你照手册填的，程序不读手册，每个数都要真的对着手册查，写上页码。

```json
{"data":{"core":{"candidates":[{"block":"充电","role":"充电管理芯片","recommend":"C16581","options":[
  {"lcsc":"C16581","mpn":"TP4056","reason":"1A 线性充电，手册 p.1；SOP-8 带散热焊盘","limits":[{"rail":"VBUS","kind":"supply","min_v":4,"max_v":8,"page":2}]},
  {"lcsc":"C725790","mpn":"TP4057","reason":"500mA，SOT-23-6 更小，充电慢一倍","limits":[{"rail":"VBUS","kind":"supply","min_v":4,"max_v":9,"page":2}]}]}]}}}
```

到 `choose` 时**停下来**，把候选、理由和推荐讲给用户，等用户回答。用户没回答之前不要交 `choices`，也不要替用户选。

已经选过、要换芯片时，把 `core` 登记为 `fail` 再 `run`：

- 库里没有合适的模块时，返回的还是原来那批候选；用户要的不在里面，直接交一份新的 `candidates`。
- 库里有合适的模块时，会先回到 `choose_module`，之后全部核心器件的候选都要重交、请用户重新选。登记之前先看一眼 `wish/core-candidates.json`，没变的照抄。先跟用户说清楚要重新选这几样。
