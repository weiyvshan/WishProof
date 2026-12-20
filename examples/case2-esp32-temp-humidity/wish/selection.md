# 选型表

需求契约第 4 版。每个 C 编号都已在嘉立创系统器件库里核对过型号。

**库存和价格未核对**：编辑器 API 读不到，下单前请在立创商城核对。

| 功能块 | 用途 | 型号 | C 编号 | 制造商 | 数量 | 取值 | 封装 | 库分类 | 约束 | 依据 | 手册 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Type-C 输入 | Type-C 母座（取电和 USB 2.0 数据） | TYPE-C-31-M-12 | C165948 | 韩国韩荣 | 1 |  | SMD | Extended Part | I1 I2 E1 | 用户选定。16P 卧贴，取 VBUS、GND、CC1、CC2 和两组 D+、D-（正反插各一组，并在一起）；SBU 不接 |  |
| Type-C 输入 | CC1、CC2 下拉（声明受电端） | 0603WAF5101T5E | C23186 | UNI-ROYAL(厚声) | 2 | 5.1kΩ | 0603 | Basic Part | I1 | Type-C 规范受电端 Rd=5.1kΩ，接 C-to-C 线时电源端才会输出 5V |  |
| Type-C 输入 | USB 数据线静电保护 | TPD2EUSB30DRTR | C97502 | TI(德州仪器) | 1 |  | SOT(9x3) | Extended Part | I4 | 德州仪器，两路数据线对地的 ESD 保护，没有电源脚。器件库标的截止电压 5.5V，数据线最高 3.6V，是它的 65%。贴着 Type-C 座放，D+、D- 先过它再去转串口芯片。没有附手册，引脚以器件库的符号为准 |  |
| Type-C 输入 | VBUS 的 TVS | SMF7.0A | C1509567 | CJ(江苏长电/长晶) | 1 |  | SOD-123FL | Extended Part | I4 | 长电，单向 TVS，器件库标的截止电压 7V，VBUS 上限 5.25V 是它的 75%；SOD-123FL。用户选的方案 B：VBUS 另加一颗 TVS。钳位电压没有核对手册，稳压芯片输入极限是 18V |  |
| 稳压 | 3.3V 线性稳压芯片 | AMS1117-3.3 | C2891839 | YONGYUTAI(永裕泰) | 1 |  | SOT-223 | Extended Part | E3 F7 | 用户选定。输出 3.3V（3.235~3.365V）、1A；500mA 时压差最大 1.25V，VBUS 4.5V 时输出约 3.25V，高于模组的 3.0V 和 CH340C 的 3.1V；峰值功耗 (5.25-3.3)V×0.4A≈0.78W，SOT-223 热阻 120°C/W | datasheets/AMS1117-3.3.pdf p.1 典型应用和引脚；p.2 极限参数；p.3 电气特性；p.4 热阻 |
| 稳压 | 稳压输入电容 | CL21A106KAYNNNE | C15850 | SAMSUNG(三星) | 1 | 10uF | 0805 | Basic Part | E3 | 稳压芯片输入端 10uF，25V 耐压，工作 5.25V |  |
| 稳压 | 稳压输出电容 | CL21A226MAQNNNE | C45783 | SAMSUNG(三星) | 1 | 22uF | 0805 | Basic Part | E3 | 稳压芯片输出端 22uF，25V 耐压，工作 3.3V；AMS1117 这类芯片要求输出端有足够的电容才稳定 |  |
| USB 转串口 | USB 转串口芯片 | CH340C | C84681 | WCH(沁恒) | 1 |  | SOP-16 | Extended Part | F8 F2 I2 I3 | 用户选定。内置时钟不用晶振；3.3V 供电时 V3 脚接 VCC（手册 p.5），串口电平和模组一致；UD+、UD- 直接接 USB，不串电阻（p.3）；用不到的 MODEM 脚悬空（p.4） | datasheets/CH340C.pdf p.3~4 引脚；p.5 供电接法；p.8~9 电气参数 |
| USB 转串口 | CH340C 电源去耦 | CC0603KRX7R9BB104 | C14663 | YAGEO(国巨) | 1 | 100nF | 0603 | Basic Part | F8 | VCC 脚外接 0.1uF 去耦（手册 p.3） |  |
| USB 转串口 | 自动下载三极管 | MMBT3904(RANGE:100-300) | C20526 | CJ(江苏长电/长晶) | 2 |  | SOT-23 | Basic Part | F5 | NPN 40V 200mA。两个三极管交叉接 DTR#、RTS#：只有 DTR、RTS 一高一低时才拉低 EN 或 IO0，这是 ESP32 开发板通用的自动下载电路，不在 CH340 或模组手册里 |  |
| USB 转串口 | 三极管基极电阻 | 0603WAF1002T5E | C25804 | UNI-ROYAL(厚声) | 2 | 10kΩ | 0603 | Basic Part | F5 | 基极限流 10kΩ：(3.3V-0.7V)/10kΩ≈0.26mA，低于 CH340C 输出高电平时 2mA 的驱动能力（手册 p.9） |  |
| ESP32 模组 | ESP32 模组 | ESP32-WROOM-32E(M113EH6400PH3Q0) | C7274980 | ESPRESSIF(乐鑫) | 1 |  | SMD-38P | Extended Part | F1 F2 F3 F7 | 用户选定。3.0~3.6V 供电，要求电源能供 500mA 以上（手册 p.14）；TXD0、RXD0 接转串口芯片，IO21、IO22 做 I2C；自举脚 IO12、IO2、IO15、IO5 不接，保持默认（p.13） | datasheets/ESP32-WROOM-32E(M113EH6400PH3Q0).pdf p.11~12 引脚；p.13 自举脚；p.14~15 电气特性；p.24 外围电路 |
| ESP32 模组 | 模组电源储能电容 | CL21A226MAQNNNE | C45783 | SAMSUNG(三星) | 1 | 22uF | 0805 | Basic Part | F7 | 模组 3V3 脚旁 22uF（手册 p.24 图 7），应付 Wi-Fi 发射时的电流突变 |  |
| ESP32 模组 | 模组电源去耦 | CC0603KRX7R9BB104 | C14663 | YAGEO(国巨) | 1 | 100nF | 0603 | Basic Part | F7 | 模组 3V3 脚旁 0.1uF（手册 p.24 图 7） |  |
| ESP32 模组 | EN、IO0 上拉 | 0603WAF1002T5E | C25804 | UNI-ROYAL(厚声) | 2 | 10kΩ | 0603 | Basic Part | F5 | EN 上拉 10kΩ，和 1uF 组成上电延时（手册 p.24：R=10kΩ、C=1uF）；IO0 上拉 10kΩ，保证不按键时正常启动 |  |
| ESP32 模组 | EN 延时电容 | CL10A105KB8NNNC | C15849 | SAMSUNG(三星) | 1 | 1uF | 0603 | Basic Part | F5 | EN 对地 1uF，和 10kΩ 组成 RC 延时（手册 p.24） |  |
| ESP32 模组 | 复位、BOOT 按键 | TS-1088-AR02016 | C720477 | XUNPU(讯普) | 2 |  | SMD,4x3mm | Basic Part | F5 | 3.9×3mm 两脚贴片轻触开关（两脚的没有“哪两脚内部相通”的问题），一个把 EN 拉到地（复位），一个把 IO0 拉到地（手动进下载模式） |  |
| ESP32 模组 | 电源指示灯（红） | NCD0805R1 | C84256 | 国星光电 | 1 |  | 0805 | Basic Part | F6 | 接在 3V3 上，亮表示稳压输出正常 |  |
| ESP32 模组 | 指示灯限流电阻 | 0603WAF1001T5E | C21190 | UNI-ROYAL(厚声) | 1 | 1kΩ | 0603 | Basic Part | F6 | (3.3V-1.6V)/1kΩ≈1.7mA（红灯压降取下限） |  |
| ESP32 模组 | 状态灯（绿） | NCD0805G1 | C84260 | 国星光电 | 1 |  | 0805 | Extended Part | F9 | 用户评审时要求换成绿灯。接模组的 IO23（37 脚，不是自举脚），高电平点亮。国星光电 0805 绿灯，和电源指示灯同一个系列；立创商城商品页：正向压降 2.5~3.6V（测试电流 20mA）、功率 72mW、400mcd。商品页没有给最大正向电流，按测试电流 20mA 当上限用；没有读厂家手册 |  |
| ESP32 模组 | 状态灯限流电阻 | 0603WAF3300T5E | C23138 | UNI-ROYAL(厚声) | 1 | 330Ω | 0603 | Basic Part | F9 | 绿灯压降高，1kΩ 时电流不到 1mA。换 330Ω：压降取下限 2.5V 时 (3.365V-2.5V)/330Ω≈2.6mA，远小于模组 GPIO 的拉电流能力（手册 p.15：40mA）；压降 3V 时约 1mA |  |
| 温湿度传感器 | I2C 温湿度传感器 | SHT30-DIS-B2.5KS | C77361 | Sensirion(瑞士盛思锐) | 1 |  | DFN-8-EP(2.5x2.5) | Extended Part | F1 F4 | 用户选定。2.15~5.5V 供电；ADDR 接地（地址 0x44），不能悬空；ALERT、nRESET 不用，悬空（手册 p.8）；R 脚和中心焊盘接地 | datasheets/SHT30-DIS-B2.5KS.pdf p.6 电气参数；p.7 极限参数；p.8~9 引脚和典型应用 |
| 温湿度传感器 | 传感器电源去耦 | CC0603KRX7R9BB104 | C14663 | YAGEO(国巨) | 1 | 100nF | 0603 | Basic Part | F4 | VDD 旁 100nF，尽量靠近传感器（手册 p.8） |  |
| 温湿度传感器 | I2C 上拉 | 0603WAF1002T5E | C25804 | UNI-ROYAL(厚声) | 2 | 10kΩ | 0603 | Basic Part | F4 | SDA、SCL 各上拉 10kΩ 到 3V3（手册 p.8 举例 Rp=10kΩ） |  |

## 未按手册核对

- Type-C 母座（取电和 USB 2.0 数据）：TYPE-C-31-M-12（C165948，位号前缀 USBC）
- USB 数据线静电保护：TPD2EUSB30DRTR（C97502，位号前缀 D）
- VBUS 的 TVS：SMF7.0A（C1509567，位号前缀 D）
- 自动下载三极管：MMBT3904(RANGE:100-300)（C20526，位号前缀 Q）
- 复位、BOOT 按键：TS-1088-AR02016（C720477，位号前缀 SW）

## 需要用户核对

- C1 打样数量（5 片）：价格读不到，由用户核对后才算满足
