# 系统预算（闸门 `budget`）

选型之前先粗算一遍，免得做到后面才发现前面要返工。要交哪些、怎么核对，`instructions` 里都有；`schema` 太大，在 `wish/needs-budget.json` 里。支持预检。

- **模块名要一直用下去：** `blocks` 里的名字，后面的核心器件、选型表、原理图的功能块、模块检查都用同一个。
- **不要编关键指标：** 输入能供多少电流、负载要多少，契约里没有就先问用户，用 `contract upsert` 补进契约（报 `NEEDS_REVISE` 时改用 `revise`）再引用。各模块的电流这时按同类器件估，`basis` 写清依据。
- **电流超了**而契约指标压不下来，停下来问用户，不要改小数字凑过去。

一份能通过的例子：

```json
{"data":{"budget":{
 "blocks":[{"name":"稳压","function":"5V 转 3.3V","constraints":["E2"]},
           {"name":"主控","function":"读传感器并发送数据","constraints":["F1","I1"]}],
 "rails":[{"name":"VBUS","min_v":4.75,"max_v":5.25,"source":"input","constraint":"E2","capacity_ma":500,"capacity_basis":"E2：USB 5V 500mA"},
          {"name":"3V3","min_v":3.2,"max_v":3.4,"source":"linear","from":"VBUS","block":"稳压","capacity_ma":300,"capacity_basis":"同类 LDO 额定 300mA"}],
 "loads":[{"block":"稳压","rail":"VBUS","typ_ma":1,"max_ma":5,"basis":"LDO 自耗"},
          {"block":"主控","rail":"3V3","typ_ma":80,"max_ma":200,"basis":"同类 MCU 加传感器"}],
 "signals":[],
 "pins":[{"block":"主控","pin":"PA9","function":"UART_TX","signal":"串口输出"}]}}}
```

几路里只有一路供电的轨（如 USB 和电池自动切换），主要的一路写 `from`，其余写进 `or_from`，如 `"or_from":[{"from":"VBAT","source":"direct"}]`；不要再在 `loads` 里写切换过来的电流。
