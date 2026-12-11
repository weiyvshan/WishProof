# 选型表

需求契约第 1 版。每个 C 编号都已在嘉立创系统器件库里核对过型号。

**库存和价格未核对**：编辑器 API 读不到，下单前请在立创商城核对。

| 功能块 | 用途 | 型号 | C 编号 | 制造商 | 数量 | 取值 | 封装 | 库分类 | 约束 | 依据 | 手册 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 充电 | Type-C 母座（只取电） | TYPE-C-31-M-12 | C165948 | 韩国韩荣 | 1 |  | SMD | Extended Part | I1 E2 | 16P 卧贴 Type-C，取 VBUS、GND、CC1、CC2，数据脚不接；5V 输入满足 E2 |  |
| 充电 | CC1、CC2 下拉（声明受电端） | 0603WAF5101T5E | C23186 | UNI-ROYAL(厚声) | 2 | 5.1kΩ | 0603 | Basic Part | I1 | Type-C 规范受电端 Rd=5.1kΩ，接 C-to-C 线时电源端才会输出 5V |  |
| 充电 | 锂电池充电芯片 | TP4056-42-EMSOP8 | C21417 | TOPPOWER(南京拓微) | 1 |  | MSOP-8-EP | Extended Part | F2 E1 E2 E3 | 单节锂电 4.2V 恒压恒流线性充电，输入 4.0~8V 覆盖 5V；按手册 p.3 图 5 接法：TEMP 接地关闭测温，CE 接 VCC | datasheets/TP4056-42-EMSOP8.pdf p.3 图 5；p.5 电气特性；p.9 RPROG |
| 充电 | PROG 电阻 RPROG | 0603WAF2201T5E | C4190 | UNI-ROYAL(厚声) | 1 | 2.2kΩ | 0603 | Basic Part | E3 | 手册 p.9 RPROG=1100/IBAT，p.5 电气特性 RPROG=2.2k 时 IBAT=500mA（425~575），满足 E3 500mA |  |
| 充电 | VCC 输入、BAT 输出电容 | CL21A106KAYNNNE | C15850 | SAMSUNG(三星) | 2 | 10uF | 0805 | Basic Part | F2 | 手册典型应用 VCC、BAT 各 10uF；25V 耐压，工作 5V 和 4.2V 都不超过一半 |  |
| 充电 | 充电中指示灯（红，接 CHRG） | NCD0805R1 | C84256 | 国星光电 | 1 |  | 0805 | Basic Part | F3 | 手册 p.3 图 5：红灯接 CHRG 表示充电中 |  |
| 充电 | 充满指示灯（绿，接 STDBY） | KT-0805G | C2297 | KENTO | 1 |  | 0805 | Basic Part | F3 | 手册 p.3 图 5：绿灯接 STDBY 表示充满 |  |
| 充电 | 指示灯限流电阻 | 0603WAF1001T5E | C21190 | UNI-ROYAL(厚声) | 2 | 1kΩ | 0603 | Basic Part | F3 | 手册典型应用 1kΩ；(5V-2V)/1k≈3mA，低于 CHRG/STDBY 的 5mA 测试条件 |  |
| 电池与开关 | 电池插座 | B2B-PH-K-S(LF)(SN) | C131337 | JST | 1 |  | 插件,P=2mm | Extended Part | I2 E1 | JST PH 2.0mm 2P 直插，对应 I2；接带保护板的单节锂电池（E6） |  |
| 电池与开关 | 电源拨动开关 | MSK12C02 | C431540 | SHOU HAN(首韩) | 1 |  | SMD,8x2.8mm | Extended Part | I3 | 单刀双掷贴片拨动开关，串在电池到 555 电路之间，只切断呼吸灯供电，不影响 TP4056 充电 |  |
| 555 振荡 | CMOS 555 定时器 | TLC555CDR | C6986 | TI(德州仪器) | 1 |  | SOIC-8 | Extended Part | F1 E4 | TLC555 单电源 2~15V，覆盖电池 3.0~4.2V（E4）；按手册 p.17 图 6-5 无稳态接法 | datasheets/TLC555CDR.pdf p.3 引脚；p.17 图 6-5 及式 1~4 |
| 555 振荡 | 定时电阻 RA | 0603WAF1002T5E | C25804 | UNI-ROYAL(厚声) | 1 | 10kΩ | 0603 | Basic Part | E5 | RA 远小于 RB，使占空比接近 50%：tH=0.693(RA+RB)C=1.59s，tL=0.693·RB·C=1.52s |  |
| 555 振荡 | 定时电阻 RB | 0603WAF2203T5E | C22961 | UNI-ROYAL(厚声) | 1 | 220kΩ | 0603 | Basic Part | E5 | 周期 T=0.693(RA+2RB)C=0.693×450k×10uF=3.1s，满足 E5 约 3s |  |
| 555 振荡 | 定时电容 C | CL21A106KAYNNNE | C15850 | SAMSUNG(三星) | 1 | 10uF | 0805 | Basic Part | E5 | 电容电压在 1/3~2/3 VDD（≤2.8V），25V 耐压余量足 |  |
| 555 振荡 | CONT 旁路电容 | 0603B103K500NT | C57112 | FH(风华) | 1 | 10nF | 0603 | Basic Part | F1 | 手册 p.17 图 6-5：CONT 接 0.01uF 到地，改善运行 |  |
| 555 振荡 | VDD 去耦电容 | CC0603KRX7R9BB104 | C14663 | YAGEO(国巨) | 1 | 100nF | 0603 | Basic Part | E4 | 芯片电源脚就近去耦，50V 耐压 |  |
| 呼吸驱动 | 基极积分电阻 | 0603WAF1202T5E | C22790 | UNI-ROYAL(厚声) | 1 | 12kΩ | 0603 | Basic Part | F1 E5 | 与 100uF 构成 τ=1.2s 的 RC，把 555 方波变成缓升缓降的基极电压，半周期 1.5s 内走完大部分 |  |
| 呼吸驱动 | 基极积分电容 | CL31A107MPHNNNE | C52922 | SAMSUNG(三星) | 1 | 100uF | 1206 | Extended Part | F1 E5 | 1206 10V，最高 4.2V 未超过额定一半太多（42%） |  |
| 呼吸驱动 | LED 驱动三极管 | MMBT3904(RANGE:100-300) | C20526 | CJ(江苏长电/长晶) | 1 |  | SOT-23 | Basic Part | F1 | NPN 40V 200mA，hFE 100~300；发射极带电阻，Ic≈(Vb-0.65V)/330Ω，基极电压线性控制亮度 |  |
| 呼吸驱动 | 发射极电阻 | 0603WAF3300T5E | C23138 | UNI-ROYAL(厚声) | 1 | 330Ω | 0603 | Basic Part | F1 | 电池 3.7V 时 LED 电流上限约 (3.7-1.9-0.2)/330≈5mA；基极电流约 50uA，在 12k 上压降 0.6V 可接受 |  |
| 呼吸驱动 | 呼吸灯（红） | NCD0805R1 | C84256 | 国星光电 | 1 |  | 0805 | Basic Part | F4 | F4 一颗红色 LED，接在三极管集电极与电源之间 |  |

## 未按手册核对

- Type-C 母座（只取电）：TYPE-C-31-M-12（C165948，位号前缀 USBC）
- 电池插座：B2B-PH-K-S(LF)(SN)（C131337，位号前缀 CN）
- 电源拨动开关：MSK12C02（C431540，位号前缀 SW）
- LED 驱动三极管：MMBT3904(RANGE:100-300)（C20526，位号前缀 Q）

## 需要用户核对

- C1 打样数量（5 片）：价格读不到，由用户核对后才算满足
