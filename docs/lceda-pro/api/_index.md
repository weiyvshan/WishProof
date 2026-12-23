# doc api

查询编辑器静态 API（命名空间 eda）。类、接口（interface）、枚举（enum）、类型（type）走同一入口：用 `doc api --class-name <类型名>` 查询；方法用 `doc api --class-name <类名> --method-name <方法名>`；接口 / 对象类型返回 fields 字段表，枚举返回 values 取值表（`writeAs` 列是代码里的完整写法，`value` 列是内核线格式）。eprj3 本地文件格式请用 `doc format`，不要用 `doc api` 查询。

| 名称 | 说明 | 可见性 |
| --- | --- | --- |
| EDMT_ItemType | 文档树项目类型 | public |
| IDMT_SchematicPageItem | 原理图图页属性 | public |
| ELIB_LibraryType | 综合库库类型 | public |
| ILIB_ClassificationIndex | 分类索引 | public |
| ELIB_SymbolType | 符号类型 | public |
| ILIB_SymbolItem | 符号属性 | public |
| IDMT_SchematicItem | 原理图属性 | public |
| IDMT_PcbItem | PCB 属性 | public |
| IDMT_BoardItem | 板子属性 | public |
| DMT_Board | 文档树 / 板子管理类 | public |
| EDMT_EditorDocumentType | 编辑器文档类型 | public |
| IDMT_EditorTabItem | 编辑器标签页 | public |
| EDMT_EditorSplitScreenDirection | 编辑器分屏方向 | public |
| IDMT_EditorSplitScreenItem | 编辑器分屏属性 | public |
| IDMT_CreateSplitScreenResult | 创建分屏结果 | public |
| IDMT_ViewportBounds | 画布可视区域边界 | public |
| EDMT_IndicatorMarkerType | 指示标记类型 | public |
| IDMT_IndicatorMarkerShape | 指示标记外形 | public |
| IDMT_IndicatorMarkerColor | 指示标记颜色 | public |
| EDMT_ProjectReadyState | 工程就绪状态 | public |
| DMT_EditorControl | 文档树 / 编辑器控制类 | public |
| EDMT_EditorTabEventType | 编辑器标签页事件类型 | public |
| DMT_Event | 文档树 / 事件类 | public |
| IDMT_FolderItem | 文件夹属性 | public |
| DMT_Folder | 文档树 / 文件夹类 | public |
| IDMT_PanelItem | 面板属性 | public |
| DMT_Panel | 文档树 / 面板管理类 | public |
| DMT_Pcb | 文档树 / PCB 管理类 | public |
| EDMT_ProjectCollaborationMode | 工程协作模式 | public |
| EDMT_ProjectFileFormat | 工程文件格式 | public |
| IDMT_BriefProjectItem | 简略工程属性 | public |
| IDMT_ProjectItem | 工程属性 | public |
| DMT_Project | 文档树 / 工程管理类 | public |
| IDMT_SchematicPageTitleBlockItem | 原理图图页明细项 | public |
| IDMT_SchematicPageTitleBlockData | 原理图图页明细表数据 | public |
| DMT_Schematic | 文档树 / 原理图管理类 | public |
| IDMT_EditorDocumentItem | 编辑器文档对象 | public |
| DMT_SelectControl | 文档树 / 选择控制类 | public |
| IDMT_SourceBoardAddOptions | 创建板子选项 | public |
| ESCH_SourceErrorCode | 源数据接口错误码 | public |
| ISCH_SourceError | 源数据接口错误信息 | public |
| IDMT_SourceBoardAddResult | 创建板子结果 | public |
| IDMT_SourceBoardGetOptions | 板子查询选项 | public |
| IDMT_SourceBoardGetAllOptions | 板子列表查询选项 | public |
| IDMT_SourceBoardRemoveOptions | 删除板子选项 | public |
| IDMT_SourceBoardRemoveResult | 删除板子结果 | public |
| IDMT_SourcePcbAddOptions | 创建 PCB 选项 | public |
| IDMT_SourcePcbAddResult | 创建 PCB 结果 | public |
| IDMT_SourcePcbUpdateOptions | 修改 PCB 选项 | public |
| IDMT_SourcePcbUpdateResult | 修改 PCB 结果 | public |
| IDMT_SourcePcbRemoveOptions | 删除 PCB 选项 | public |
| IDMT_SourcePcbRemoveResult | 删除 PCB 结果 | public |
| IDMT_SourceProjectVirtualOpenOptions | 虚拟打开工程选项 | public |
| TDMT_SourceProjectDocumentTree | 源数据工程文档树 | public |
| IDMT_SourceProjectVirtualOpenResult | 虚拟打开工程结果 | public |
| IDMT_SourceProjectCloseVirtualOptions | 关闭虚拟打开工程的选项 | public |
| IDMT_SourceProjectCloseVirtualResult | 关闭虚拟打开工程的结果 | public |
| IDMT_SourceProjectVirtualOpenedItem | 已虚拟打开的工程条目 | public |
| IDMT_SourceSchematicGrid | 图页格栅属性 | public |
| IDMT_SourceSchematicUpdatePageOptions | 图页属性修改选项 | public |
| IDMT_SourceSchematicUpdatePageResult | 图页属性修改结果 | public |
| IDMT_SourceSchematicAddSchematicOptions | 创建原理图选项 | public |
| IDMT_SourceSchematicAddSchematicResult | 创建原理图结果 | public |
| IDMT_SourceSchematicAddPageOptions | 创建原理图图页选项 | public |
| IDMT_SourceSchematicAddPageResult | 创建原理图图页结果 | public |
| IDMT_SourceSchematicRemoveSchematicOptions | 删除原理图选项 | public |
| IDMT_SourceSchematicRemoveSchematicResult | 删除原理图结果 | public |
| IDMT_SourceSchematicRemovePageOptions | 删除原理图图页选项 | public |
| IDMT_SourceSchematicRemovePageResult | 删除原理图图页结果 | public |
| IDMT_TeamItem | 团队属性 | public |
| DMT_Team | 文档树 / 团队类 | public |
| IDMT_WorkspaceItem | 工作区属性 | public |
| IDMT_WorkspaceTreeProjectItem | 工作区树中的工程节点属性 | public |
| IDMT_FolderTreeItem | 文件夹树节点属性 | public |
| IDMT_TeamTreeItem | 团队树节点属性 | public |
| IDMT_WorkspaceTreeItem | 工作区树节点属性 | public |
| DMT_Workspace | 文档树 / 工作区类 | public |
| ESYS_Unit | 单位 | public |
| ILIB_3DModelItem | 3D 模型属性 | public |
| ILIB_3DModelSearchItem | 搜索到的 3D 模型属性 | public |
| LIB_3DModel | 综合库 / 3D 模型类 | public |
| ILIB_CbbItem | 复用模块属性 | public |
| ILIB_CbbSearchItem | 搜索到的复用模块属性 | public |
| LIB_Cbb | 综合库 / 复用模块类 | public |
| ILIB_ClassificationNameInfo | 分类名称信息 | public |
| ILIB_ClassificationRef | 分类引用（名称与 UUID） | public |
| ILIB_ClassificationTreeNode | 分类树节点（带 UUID） | public |
| ILIB_ClassificationNode | 分类树节点（分类无 UUID，以名称为唯一标识） | public |
| LIB_Classification | 综合库 / 库分类索引类 | public |
| ILIB_DeviceAssociationItemIndex | 器件关联元素索引 | public |
| ILIB_DeviceAssociation | 器件创建关联参数 | public |
| ILIB_DeviceExtendPropertyItem | 器件扩展属性 | public |
| ILIB_DeviceModifyAssociation | 器件修改关联参数 | public |
| ILIB_DeviceModifyProperty | 器件修改扩展属性 | public |
| ILIB_DeviceAssociationItem | 器件关联符号、封装属性 | public |
| ILIB_DeviceItem | 器件属性 | public |
| ILIB_DeviceSearchItem | 搜索到的器件属性 | public |
| ILIB_DeviceBatchSearchQuery | 批量搜索的单个查询 | public |
| ILIB_DeviceBatchSearchOptions | 批量搜索的入参 | public |
| ILIB_DeviceBatchSearchSymbol | 批量搜索命中的关联符号 | public |
| ILIB_DeviceBatchSearchFootprint | 批量搜索命中的关联封装 | public |
| ILIB_DeviceBatchSearchItem | 批量搜索命中的单个器件 | public |
| ILIB_DeviceBatchSearchGroup | 批量搜索中单个搜索词的分组结果 | public |
| ILIB_DevicePropertiesForSearch | 可用于精确搜索的器件参数 | public |
| LIB_Device | 综合库 / 器件类 | public |
| ILIB_FootprintModel3D | 封装关联 3D 模型 | public |
| IPCB_DocumentBBox | 轴对齐包围盒 | public |
| ELIB_FootprintPadShape | 封装焊盘形状 | public |
| ELIB_FootprintPadType | 封装焊盘功能 | public |
| ILIB_FootprintPadGeometry | 封装焊盘几何 | public |
| ILIB_FootprintGeometry | 封装几何 | public |
| ILIB_FootprintItem | 封装属性 | public |
| ILIB_FootprintSearchItem | 搜索到的封装属性 | public |
| ILIB_FootprintPropertiesForSearch | 可用于精确搜索的封装参数 | public |
| ILIB_FootprintRenderImageSource | 封装渲染图来源 | public |
| ELIB_FootprintWizardOrigin | 封装向导的封装原点位置 | public |
| ILIB_FootprintWizardCommonParams | 封装向导的公共参数 | public |
| ELIB_FootprintWizardType |  /**  封装向导类型 | public |
| ELIB_FootprintWizardComponentType | 封装向导的器件类型 | public |
| ELIB_FootprintWizardPadShape | 封装向导的焊盘形状 | public |
| TLIB_FootprintWizardDimension | 允许按最小值与最大值给出的尺寸 | public |
| ILIB_FootprintWizardAxialParams | 轴向引线封装的向导参数 | public |
| ELIB_FootprintWizardCorner | 封装向导的自定义锡膏层拐角类型 | public |
| ILIB_FootprintWizardCustomPasteMask | 自定义锡膏层参数 | public |
| ELIB_FootprintWizardFirstPinPosition | 封装向导的第一引脚位置 | public |
| ILIB_FootprintWizardBgaParams | 球栅阵列封装的向导参数 | public |
| ILIB_FootprintWizardChipParams | 片式元件封装的向导参数 | public |
| ILIB_FootprintWizardChipArrayParams | 片式阵列元件封装的向导参数 | public |
| ELIB_FootprintWizardEntityColour | 封装向导的 3D 模型本体颜色 | public |
| ILIB_FootprintWizardRadialParams | 径向引线封装的向导参数 | public |
| ILIB_FootprintWizardDfn4Params | 双扁平无引脚封装的向导参数 | public |
| ILIB_FootprintWizardDipParams | 双列直插封装的向导参数 | public |
| ILIB_FootprintWizardECapParams | 电解电容封装的向导参数 | public |
| ILIB_FootprintWizardHeaderHParams | 卧式排针封装的向导参数 | public |
| ILIB_FootprintWizardHeaderVParams | 立式排针封装的向导参数 | public |
| ILIB_FootprintWizardThermalPad | 散热焊盘参数 | public |
| ILIB_FootprintWizardQfnParams | 方形扁平无引脚封装的向导参数 | public |
| ILIB_FootprintWizardQfpParams | 方形扁平封装的向导参数 | public |
| ILIB_FootprintWizardSodParams | 小外形二极管封装的向导参数 | public |
| ILIB_FootprintWizardSoicSopParams | 小外形集成电路封装的向导参数 | public |
| ILIB_FootprintWizardSot23Params | 小外形晶体管封装的向导参数 | public |
| ILIB_FootprintWizardSot223Params | 小外形功率晶体管封装的向导参数 | public |
| ILIB_FootprintWizardToDpakParams | TO-DPAK 功率封装的向导参数 | public |
| TLIB_FootprintWizardParams | 封装向导参数 | public |
| LIB_Footprint | 综合库 / 封装类 | public |
| ILIB_LibraryInfo | 库信息 | public |
| ILIB_ExtendLibraryClassificationIndex | 外部库分类索引 | public |
| ILIB_ExtendLibraryFunctions | 外部库方法 | public |
| ILIB_ExtendLibraryItemIndex | 外部库元素索引 | public |
| ILIB_ExtendLibraryItem | 外部库元素 | public |
| ELIB_PreviewType | 预览视图类型 | public |
| ILIB_ExtendLibraryDeviceFunctions | 外部库器件方法 | public |
| ILIB_ExtendLibraryUserIndex | 外部库用户索引 | public |
| ILIB_ExtendLibrarySearchResultDataLine | 外部库搜索结果数据行 | public |
| ILIB_ExtendLibrarySymbolFunctions | 外部库符号方法 | public |
| ILIB_ExtendLibraryFootprintFunctions | 外部库封装方法 | public |
| ILIB_ExtendLibraryCbbFunctions | 外部库复用模块方法 | public |
| ILIB_ExtendLibrary3DModelFunctions | 外部库 3D 模型方法 | public |
| ILIB_RegisterExtendLibraryFunctions | 外部库注册的方法集合 | public |
| ILIB_RegisterExtendLibraryProps | 注册外部库的附加配置 | public |
| ELIB_LibrariesReadyState | 库列表就绪状态 | public |
| LIB_LibrariesList | 综合库 / 库列表类 | public |
| ILIB_PanelLibraryItem | 面板库属性 | public |
| ILIB_PanelLibrarySearchItem | 搜索到的面板库属性 | public |
| LIB_PanelLibrary | 综合库 / 面板库类 | public |
| ILIB_LibraryItem | 库属性 | public |
| LIB_SelectControl | 综合库 / 选择控制类 | public |
| ILIB_SimulationModelFileProps | 仿真模型创建参数（模型文件） | public |
| ILIB_SimulationModelDataProps | 仿真模型创建参数（模型数据） | public |
| ILIB_SimulationModelModifyProps | 仿真模型修改参数 | public |
| ELIB_SimulationModelType | 仿真模型类型 | public |
| ILIB_SimulationModelItem | 仿真模型属性 | public |
| ILIB_SimulationModelSearchItem | 搜索到的仿真模型属性 | public |
| LIB_SimulationModel | 综合库 / 仿真模型类 | public |
| ISCH_DocumentBBox | 轴对齐包围盒 | public |
| ELIB_SymbolPinSide | 符号引脚所在边 | public |
| ESCH_PrimitivePinType | 引脚类型 | public |
| ILIB_SymbolPinGeometry | 符号引脚几何 | public |
| ILIB_SymbolTextAnchor | 符号文本锚点 | public |
| ILIB_SymbolGeometry | 符号几何 | public |
| ILIB_SymbolSearchItem | 搜索到的符号属性 | public |
| ILIB_SymbolPropertiesForSearch | 可用于精确搜索的符号参数 | public |
| ILIB_SymbolRenderImageSource | 符号渲染图来源 | public |
| ELIB_SymbolWizardOrigin | 符号向导的原点位置 | public |
| ILIB_SymbolWizardCommonParams | 符号向导参数中与引脚排布无关的部分 | public |
| ELIB_SymbolWizardType |  /**  符号向导类型 | public |
| ELIB_SymbolWizardPinNumberDirection | 符号向导的引脚编号方向 | public |
| ILIB_SymbolWizardDipParams | 双列直插符号的向导参数 | public |
| ILIB_SymbolWizardQfpParams | 四边出脚符号的向导参数 | public |
| ILIB_SymbolWizardSipParams | 单列直插符号的向导参数 | public |
| TLIB_SymbolWizardParams | 符号向导参数 | public |
| LIB_Symbol | 综合库 / 符号类 | public |
| IPCB_3DPreviewEngineInfo | PCB 3D 预览场景引擎信息 | public |
| IPCB_3DPreviewCameraPose | PCB 3D 预览相机姿态 | public |
| PCB_3DPreview | PCB 3D 预览管理类 | public |
| IPCB_DfmRule | DFM 规则项 | public |
| IPCB_DfmAvailability | DFM 可用性 | public |
| IPCB_DfmCheckOptions | DFM 检查入参 | public |
| IPCB_ViolationBase | 检查违规项公共字段 | public |
| IPCB_DfmIssue | DFM 问题项 | public |
| IPCB_DfmCheckResult | DFM 检查结果 | public |
| PCB_Dfm | PCB & 封装 / 可制造性设计（DFM）类 | public |
| EPCB_DocumentRatlineCalculatingActiveStatus | 文档飞线计算功能状态 | public |
| IPCB_Point | 坐标点 | public |
| IPCB_CanvasOriginOffset | 画布原点偏移 | public |
| EPCB_PrimitiveType | 图元类型 | public |
| IPCB_Primitive | PCB 图元 | public |
| IPCB_RatlineQueryOptions | 飞线查询入参 | public |
| IPCB_Ratline | 飞线 | public |
| EPCB_AutoRoutingCornerStyle | 自动布线拐角风格 | public |
| EPCB_AutoRoutingExistingPrimitiveMode | 自动布线对已有导线/过孔的处理方式 | public |
| EPCB_AutoRoutingOptimization | 自动布线效果优先级 | public |
| IPCB_AutoRouteLayerOption | 极速引擎单层策略 | public |
| IPCB_AutoRouteNetClass | 极速引擎单端网络类 | public |
| IPCB_AutoRoutePairClass | 极速引擎差分对类 | public |
| IPCB_AutoRouteEngineConfig | 极速引擎布线配置 | public |
| EPCB_LayerId | 图层 ID | public |
| TPCB_LayersOfInner | 内层 | public |
| TPCB_LayersOfCopper | 铜箔所属层 | public |
| IPCB_AutoRoutingProps | 自动布线入参 | public |
| IPCB_AutoRoutingResult | 自动布线结果 | public |
| IPCB_AutoLayoutResult | 自动布局结果 | public |
| ISYS_JobHandle | 作业句柄 | public |
| EPCB_LayerType | 图层类型 | public |
| EPCB_LayerStatus | 层状态 |  |
| IPCB_LayerItem | 图层属性 | public |
| TPCB_LayersOfPad | 焊盘所属层 | public |
| EPCB_PrimitivePadShapeType | 焊盘外形种类 | public |
| TPCB_PolygonSourceArray | 单多边形源数组 | public |
| TPCB_PrimitivePadShape | 焊盘外形 | public |
| EPCB_PrimitivePadHoleType | 焊盘钻孔类型 | public |
| TPCB_PrimitivePadHole | 焊盘钻孔 | public |
| EPCB_PrimitivePadType | 焊盘类型 | public |
| TPCB_PrimitiveSpecialPadShape | 特殊焊盘外形 | public |
| IPCB_PrimitiveSolderMaskAndPasteMaskExpansion | 阻焊/助焊扩展 | public |
| EPCB_PrimitivePadHeatWeldingConnectionMethod | 焊盘热焊连接方式 | public |
| IPCB_PrimitivePadHeatWelding | 焊盘热焊优化参数 | public |
| IPCB_PrimitivePad | 焊盘图元 | public |
| IAutoRouteBoardSources | 构建板模型所需的扩展 API 句柄 |  |
| ESYS_JobState | 作业状态 | public |
| ISYS_JobStatus | 作业状态详情 | public |
| ISYS_JobLogEntry | 作业日志条目 | public |
| IPCB_AutoRouteIterationData | 自动布线引擎当前迭代阶段的最优解 | public |
| IPCB_AutoLayoutIterationData | 自动布局引擎当前迭代阶段的最优解 | public |
| IPCB_AutoJobProgress | 自动布线 / 自动布局作业进度统计 | public |
| IPCB_AutoJobSnapshot | 自动布线作业实时快照 | public |
| IPCB_CommandGroupResult | 命令组开启结果 | public |
| TPCB_FanoutType | 扇出方式 | public |
| IPCB_FanoutOptions | 扇出入参 | public |
| IPCB_FanoutResult | 扇出结果 | public |
| PCB_Document | PCB & 封装 / 文档操作类 | public |
| IPCB_EqualLengthNetGroupItem | 等长网络组属性 | public |
| IPCB_NetClassItem | 网络类属性 | public |
| IPCB_DifferentialPairItem | 差分对属性 | public |
| IPCB_PadPairGroupItem | 焊盘对组属性 | public |
| IPCB_PadPairMinWireLengthItem | 焊盘对最短导线长度属性 | public |
| IPCB_DrcViolation | DRC 违规项 | public |
| IPCB_DrcResult | DRC 结果 | public |
| IPCB_DrcCheckDetailedOptions | DRC 详细检查入参 | public |
| PCB_Drc | PCB & 封装 / 设计规则检查（DRC）类 | public |
| EPCB_MouseEventType | 鼠标事件类型 | public |
| EPCB_PrimitiveEventType | 图元事件类型 | public |
| EPCB_NetEventType | 网络事件类型 | public |
| PCB_Event | PCB & 封装 / 事件类 | public |
| TPCB_LayersOfCustom | 自定义层 | public |
| TPCB_LayersInTheSelectable | 可选中图层 | public |
| EPCB_LayerColorConfiguration | 图层颜色配置 | public |
| EPCB_PcbPlateType | PCB 板材类型 | public |
| TPCB_LayerTypesOfInnerLayer | 内层允许设置的图层类型 | public |
| IPCB_LayerModifyOptions | 图层属性修改参数 | public |
| EPCB_InactiveLayerDisplayMode | 非激活层展示模式 | public |
| IPCB_StackupLayer | 物理叠层单层数据 | public |
| IPCB_Stackup | 物理叠层数据 | public |
| PCB_Layer | PCB & 封装 / 图层操作类 | public |
| IPCB_ManufactureDataGerberDigitalFormat | Gerber 数字格式 | public |
| IPCB_ManufactureDataGerberOtherOptions | Gerber 导出其它选项 | public |
| IPCB_ManufactureDataGerberLayerConfig | Gerber 导出层配置 | public |
| IPCB_ManufactureDataBomFilterOption | BOM 过滤规则 | public |
| IPCB_BomPropertiesTableColumns | BOM 列的属性及排序规则 | public |
| ESYS_NetlistType | 网表类型 | public |
| IPCB_ManufactureDataLayerSelection | 导出层配置 | public |
| EPCB_PdfOutputMethod | PDF 输出方式 | public |
| IPCB_ManufactureDataPdfContentConfig | PDF 内容配置 | public |
| IPCB_ManufactureDataPdfWatermarkFontSize | PDF 水印字号 | public |
| IPCB_ManufactureDataPdfWatermarkFontStyle | PDF 水印字体样式 | public |
| IPCB_ManufactureDataPdfWatermarkStyleConfig | PDF 水印样式配置 | public |
| IPCB_ManufactureDataPdfWatermarkOptions | PDF 水印配置 | public |
| IPCB_ManufactureDataPdfGraphPageConfig | PDF 图页配置 | public |
| IPCB_ManufactureDataOdbOtherData | ODB++ 导出其它选项 | public |
| IPCB_ManufactureDataObjectConfig | 导出对象配置 | public |
| PCB_ManufactureData | PCB & 封装 / 生产资料类 | public |
| ISYS_MathPoint | 离散点 | public |
| IPCB_DiscretizeOptions | 离散化选项 | public |
| IPCB_DiscretizedPoint | 离散化点 | public |
| IPCB_Polygon | 单多边形 | public |
| IPCB_ComplexPolygon | 复杂多边形 | public |
| PCB_MathPolygon | PCB & 封装 / 多边形数学类 | public |
| IPCB_NetInfo | 网络属性 | public |
| PCB_Net | PCB & 封装 / 网络类 | public |
| IPCB_PrimitiveBBox | 图元包围盒 | public |
| IPCB_BBox | 包围盒 | public |
| IPCB_FindPrimitivesOptions | 空间查询入参 | public |
| IPCB_PrimitiveSummary | 图元摘要 | public |
| PCB_Primitive | PCB & 封装 / 图元类 | public |
| IPCB_PrimitiveAPI | PCB 图元接口 | public |
| TPCB_LayersOfLine | 线所属层 | public |
| EPCB_PrimitiveArcInteractiveMode | 圆弧交互模式 | public |
| EPCB_PrimitiveViaType | 过孔类型 | public |
| IPCB_PrimitiveVia | 过孔图元 | public |
| IPCB_PrimitiveLine | 直线图元 | public |
| IPCB_PrimitiveArc | 圆弧线图元 | public |
| IPCB_PrimitiveArcModifyOptions | 圆弧线图元修改参数 | public |
| PCB_PrimitiveArc | PCB & 封装 / 圆弧线图元类 | public |
| TPCB_LayersOfImage | 复杂多边形图（SVG 图像、文本）所属层 | public |
| EPCB_PrimitiveStringAlignMode | 文本对齐模式 | public |
| IPCB_PrimitiveAttribute | 属性图元 | public |
| IPCB_PrimitiveAttributeModifyOptions | 属性图元修改参数 | public |
| PCB_PrimitiveAttribute | PCB & 封装 / 属性图元类 | public |
| IPCB_PrimitiveComponentLibraryItem | 关联库器件或封装的定位 | public |
| IPCB_PrimitiveComponentFootprintLibraryItem | 以封装身份放置的库项定位 | public |
| TPCB_LayersOfComponent | 器件所属层 | public |
| IPCB_PrimitiveComponentLibraryItemInfo | 器件关联的库项信息 | public |
| IPCB_PrimitiveComponentPadInfo | 器件焊盘摘要 | public |
| TPCB_LayersOfFill | 填充所属层 | public |
| EPCB_PrimitiveFillMode | 填充图元填充模式 | public |
| EPCB_PrimitivePourFillMethod | 覆铜填充方法 | public |
| IPCB_PrimitivePouredPourFill | 覆铜填充区域 | public |
| IPCB_PrimitivePoured | 覆铜填充图元 | public |
| TPCB_LayersOfRegion | 区域所属层 | public |
| EPCB_PrimitiveRegionRuleType | 区域图元区域规则类型 | public |
| IPCB_PrimitiveRegion | 区域图元 | public |
| IPCB_PrimitivePour | 覆铜边框图元 | public |
| IPCB_PrimitiveFill | 填充图元 | public |
| IPCB_PrimitivePolyline | 折线图元 | public |
| IPCB_PrimitiveComponentPad | 器件焊盘图元 | public |
| IPCB_PrimitiveComponent | 器件图元 | public |
| IPCB_PrimitiveComponentModifyOptions | 器件修改参数 | public |
| PCB_PrimitiveComponent | PCB & 封装 / 器件图元类 | public |
| EPCB_PrimitiveDimensionType | 尺寸标注类型 | public |
| TPCB_PrimitiveDimensionCoordinateSet | 尺寸标注坐标集 | public |
| TPCB_LayersOfDimension | 尺寸标注所属层 | public |
| IPCB_PrimitiveDimension | 尺寸标注图元 | public |
| IPCB_PrimitiveDimensionModifyOptions | 尺寸标注修改参数 | public |
| PCB_PrimitiveDimension | PCB & 封装 / 尺寸标注图元类 | public |
| IPCB_PrimitiveFillModifyOptions | 填充图元修改参数 | public |
| PCB_PrimitiveFill | PCB & 封装 / 填充图元类 | public |
| IPCB_PrimitiveImage | 图像图元 | public |
| IPCB_PrimitiveImageModifyOptions | 图像修改参数 | public |
| PCB_PrimitiveImage | PCB & 封装 / 图像图元类 | public |
| IPCB_PrimitiveLineModifyOptions | 直线修改参数 | public |
| PCB_PrimitiveLine | PCB & 封装 / 直线图元类 | public |
| TPCB_LayersOfObject | 二进制内嵌对象所属层 | public |
| IPCB_PrimitiveObject | 二进制内嵌对象图元 | public |
| IPCB_PrimitiveObjectModifyOptions | 二进制内嵌对象图元修改参数 | public |
| PCB_PrimitiveObject | PCB & 封装 / 二进制内嵌对象图元类 | public |
| IPCB_PrimitivePadModifyOptions | 焊盘图元修改参数 | public |
| PCB_PrimitivePad | PCB & 封装 / 焊盘图元类 | public |
| IPCB_PrimitivePolylineModifyOptions | 折线图元修改参数 | public |
| PCB_PrimitivePolyline | PCB & 封装 / 折线图元类 | public |
| IPCB_PrimitivePourModifyOptions | 覆铜边框图元修改参数 | public |
| PCB_PrimitivePour | PCB & 封装 / 覆铜边框图元类 | public |
| PCB_PrimitivePoured | PCB & 封装 / 覆铜填充图元类 | public |
| IPCB_PrimitiveRegionModifyOptions | 区域图元修改参数 | public |
| PCB_PrimitiveRegion | PCB & 封装 / 禁止区域和约束区域图元类 | public |
| IPCB_PrimitiveString | 文本图元 | public |
| IPCB_PrimitiveStringModifyOptions | 文本图元修改参数 | public |
| PCB_PrimitiveString | PCB & 封装 / 文本图元类 | public |
| IPCB_PrimitiveViaModifyOptions | 过孔图元修改参数 | public |
| PCB_PrimitiveVia | PCB & 封装 / 过孔图元类 | public |
| IPCB_RayTracerBackgroundConfig | 光追背景配置 | public |
| IPCB_RayTracerRendererConfig | 光追渲染器配置 | public |
| IPCB_RayTracerLightConfig | 光追光源配置 | public |
| IPCB_RayTracerTexture | 光追贴图（名称 + 缩放） | public |
| IPCB_RayTracerMaterialConfig | 光追选中材质（PBR）配置 | public |
| IPCB_RayTracerPcbMaterialConfig | 光追 PCB 材质配置 | public |
| IPCB_RayTracerRenderConfigurations | 光追渲染配置 | public |
| IPCB_RayTracerSceneElementTransform | 光追场景元素变换参数 | public |
| IPCB_RayTracerSceneElement | 光追场景元素 | public |
| PCB_RayTracerEngine | PCB & 封装 / 光线追踪引擎类 | public |
| PCB_SelectControl | PCB & 封装 / 选择控制类 | public |
| ISPCB_SourcePrimitiveComponentAddFromLibraryFileOptions | 从库文件放置器件选项 | public |
| ISPCB_SourcePrimitiveResult | PCB 图元结果 | public |
| ISPCB_SourcePrimitiveComponentAddResult | PCB 器件放置结果 | public |
| PNL_Document | 面板 / 文档操作类 | public |
| ESCH_PrimitiveType | 图元类型 | public |
| ISCH_Primitive | 原理图图元 | public |
| ISCH_DocumentAutoRoutingOptions | 自动布线参数 | public |
| ISCH_DocumentAutoLayoutOptions | 自动布局参数 | public |
| ISCH_SourceIdentity | 源数据接口目标标识 | public |
| ISCH_SourceRegion | 源数据区域 | public |
| ESCH_SourceElementType | 源数据元素类型 | public |
| ISCH_DocumentGetElementsInRegionOptions | 区域查询选项 | public |
| ISCH_DocumentRegionGeometry | 区域查询图形几何 | public |
| ISCH_DocumentRegionElement | 区域查询结果条目 | public |
| ISCH_DocumentRenderRegionOptions | 区域渲染选项 | public |
| ISCH_DocumentOverlapComponent | 重叠检查中的器件实例 | public |
| ISCH_DocumentComponentOverlap | 原理图器件的疑似重叠条目 | public |
| ISCH_DocumentComponentOverlapResult | 原理图图页的器件重叠检查结果 | public |
| ISCH_DocumentWaitForAllDocsConsistentParams | 文档一致性等待参数 | public |
| ISCH_DocumentWaitForAllDocsConsistentDocDetail | 文档一致性超时诊断条目 | public |
| ISCH_DocumentWaitForAllDocsConsistentResult | 文档一致性等待结果 | public |
| SCH_Document | 原理图 & 符号 / 文档操作类 | public |
| ISCH_DrcErrorPrimitive | DRC 错误涉及的图元 | public |
| ISCH_DrcError | DRC 错误条目 | public |
| SCH_Drc | 原理图 & 符号 / 设计规则检查（DRC）类 | public |
| ESCH_MouseEventType | 鼠标事件类型 | public |
| ESCH_PrimitiveEventType | 图元事件类型 | public |
| ESCH_DynamicSimulationEnginePullEventType | 动态仿真引擎拉取事件类型 | public |
| ESCH_SpiceSimulationEnginePullEventType | Spice 仿真引擎拉取事件类型 | public |
| SCH_Event | 原理图 & 符号 / 事件类 | public |
| ISCH_AssemblyVariantsConfig | 装配体变量配置 | public |
| ISCH_BomFilterRule | BOM 筛选规则 | public |
| ESCH_SimulationNetlistType | 仿真网表类型 | public |
| ESCH_ExportDocumentFileType | 导出文档文件类型 | public |
| ISCH_ExportDocumentSize | 导出文档尺寸 | public |
| ISCH_ExportDocumentTypeSpecificParams | 导出文档类型特定参数 | public |
| ISCH_ExportDocumentObjectSpecificParams | 导出文档对象特定参数 | public |
| ISCH_ExportPngResolution | 导出 PNG 分辨率 | public |
| SCH_ManufactureData | 原理图 & 符号 / 生产资料类 | public |
| ISCH_WireInfo | 导线属性 | public |
| ISCH_NetInfo | 网络属性 | public |
| ISCH_ProjectNetInfo | 工程网络属性 | public |
| ESCH_NetlistImportNetType | 网表导入时的网络处理方式 | public |
| SCH_Netlist | 原理图 & 符号 / 网表类 | public |
| ISCH_PrimitiveBBox | 图元包围盒 | public |
| SCH_Primitive | 原理图 & 符号 / 图元类 | public |
| ISCH_PrimitiveAPI | 原理图图元接口 | public |
| ESCH_PrimitiveLineType | 线型 | public |
| ISCH_PrimitiveArc | 圆弧图元 | public |
| ISCH_PrimitiveArcModifyOptions | 圆弧图元修改参数 | public |
| SCH_PrimitiveArc | 原理图 & 符号 / 圆弧图元类 | public |
| ESCH_PrimitiveTextAlignMode | 文本对齐模式 | public |
| ISCH_PrimitiveAttribute | 属性图元 | public |
| ISCH_PrimitiveAttributeModifyOptions | 属性图元修改参数 | public |
| SCH_PrimitiveAttribute | 原理图 & 符号 / 属性图元类 | public |
| ISCH_PrimitiveBus | 总线图元 | public |
| ISCH_PrimitiveBusModifyOptions | 总线图元修改参数 | public |
| SCH_PrimitiveBus | 原理图 & 符号 / 总线图元类 | public |
| ESCH_PrimitiveFillStyle | 填充样式 | public |
| ISCH_PrimitiveCircle | 圆图元 | public |
| ISCH_PrimitiveCircleModifyOptions | 圆图元修改参数 | public |
| SCH_PrimitiveCircle | 原理图 & 符号 / 圆图元类 | public |
| ISCH_PrimitiveComponentRef | 关联库器件或符号的标识 | public |
| ISCH_PrimitiveComponentDeviceRef | 关联库器件标识 | public |
| ISCH_PrimitiveComponentSymbolRef | 关联库符号标识 | public |
| ESCH_PrimitiveComponentType | 器件类型 | public |
| ISCH_LibraryObjectInfo | 关联库对象信息 | public |
| ESCH_PrimitivePinShape | 引脚形状 | public |
| ISCH_PrimitivePin | 引脚图元 | public |
| ISCH_PrimitiveComponentPin | 器件引脚图元 | public |
| ISCH_PrimitiveComponent | 器件图元 | public |
| ISCH_CbbSymbolRef | 关联库复用模块符号标识 | public |
| ISCH_CbbInfo | 关联复用模块信息 | public |
| ISCH_CbbSymbolInfo | 关联复用模块符号信息 | public |
| ISCH_PrimitiveCbbSymbolComponent | 复用模块符号图元 | public |
| ISCH_CbbSchematicPageRef | 复用模块原理图图页标识 | public |
| ISCH_PrimitiveComponentModifyOptions | 器件修改参数 | public |
| ISCH_PrimitiveComponentPropertyMap | 器件属性键值对 | public |
| NetportDeviceName | 网络端口符号对应的器件名称 |  |
| SchToolBarDeviceName | 悬浮框特殊符号对应的器件名称 |  |
| SCH_PrimitiveComponent | 原理图 & 符号 / 器件图元类 | public |
| ISCH_PrimitivePinModifyOptions | 引脚图元修改参数 | public |
| SCH_PrimitivePin | 原理图 & 符号 / 引脚图元类 | public |
| ISCH_PrimitivePolygon | 多边形（折线）图元 | public |
| ISCH_PrimitivePolygonModifyOptions | 多边形图元修改参数 | public |
| SCH_PrimitivePolygon | 原理图 & 符号 / 多边形（折线）图元类 | public |
| ISCH_PrimitiveRectangle | 矩形图元 | public |
| ISCH_PrimitiveRectangleModifyOptions | 矩形图元修改参数 | public |
| SCH_PrimitiveRectangle | 原理图 & 符号 / 矩形图元类 | public |
| ISCH_PrimitiveText | 文本图元 | public |
| ISCH_PrimitiveTextModifyOptions | 文本图元修改参数 | public |
| SCH_PrimitiveText | 原理图 & 符号 / 文本图元类 | public |
| ISCH_PrimitiveWire | 导线图元 | public |
| ISCH_PrimitiveWireModifyOptions | 导线图元修改参数 | public |
| SCH_PrimitiveWire | 原理图 & 符号 / 导线图元类 | public |
| ISCH_CanvasPoint | 画布坐标点 | public |
| SCH_SelectControl | 原理图 & 符号 / 选择控制类 | public |
| ESCH_DynamicSimulationEnginePushEventType | 动态仿真引擎推送事件类型 | public |
| ESCH_SpiceSimulationEnginePushEventType | Spice 仿真引擎推送事件类型 | public |
| SCH_SimulationEngine | 原理图 & 符号 / 仿真引擎类 | public |
| ISCH_SourceDocumentFunctionGroup | 功能分组信息 | public |
| ISCH_SourceDocumentTransformFunctionGroupOptions | 功能分组转换选项 | public |
| ISCH_SourceDocumentTransformFunctionGroupResult | 功能分组转换结果 | public |
| ISCH_SourceDocumentRemoveFunctionGroupOptions | 功能分组删除选项 | public |
| ISCH_SourceDocumentRemoveFunctionGroupResult | 功能分组删除结果 | public |
| ISCH_SourceDocumentPersistState | 落盘状态快照 | public |
| ISCH_SourceDocumentWaitPersistOptions | 等待落盘完成的选项 | public |
| SCH_SourceDocument | 原理图 & 符号 / 源数据文档类 | public |
| ISCH_SourceDrcViolation | 业务层 DRC 违规项 | public |
| ISCH_SourceDrcCheckResult | 业务层 DRC 检查结果 | public |
| ISCH_SourcePrimitiveIdOptions | 源数据接口目标标识（含单个图元 ID） | public |
| ISCH_SourceNetConnection | 网络连接点 | public |
| ISCH_SourceNetConnectionsResult | 网络连接关系 | public |
| ISCH_SourceNetlistGetNetlistInRegionOptions | 区域网表查询选项 | public |
| ISCH_SourceNetlistNetPin | 网表网络中的连接引脚 | public |
| ISCH_SourceNetlistNetFlag | 网表网络中的网络符号 | public |
| ISCH_SourceNetlistNet | 网表网络 | public |
| ISCH_SourceNetlistRegionResult | 网表查询结果 | public |
| ISCH_SourcePinGetGeometryOptions | 引脚几何查询选项 | public |
| ESCH_SourcePinSide | 引脚所在边 | public |
| ISCH_SourcePinGeometryItem | 引脚几何信息 | public |
| ISCH_SourcePinNoConnectOptions | 设置引脚 No-Connect 属性选项 | public |
| ISCH_SourcePinNoConnectResult | 引脚 No-Connect 属性结果 | public |
| SCH_SourcePin | 原理图 & 符号 / 源数据引脚类 | public |
| ISCH_SourcePrimitiveArcAddOptions | 圆弧创建选项 | public |
| ISCH_SourcePrimitiveResult | 源数据图元标识结果 | public |
| SCH_SourcePrimitiveArc | 原理图 & 符号 / 源数据圆弧类 | public |
| ISCH_SourcePrimitiveAttributeAddNetLabelOptions | 网络标签创建选项 | public |
| ISCH_SourcePrimitiveAttributeNetLabelResult | 网络标签结果 | public |
| ISCH_SourcePrimitiveAttributeUpdateNetLabelOptions | 网络标签修改选项 | public |
| SCH_SourcePrimitiveAttribute | 原理图 & 符号 / 源数据属性类 | public |
| ISCH_SourcePrimitiveCircleAddOptions | 圆形创建选项 | public |
| SCH_SourcePrimitiveCircle | 原理图 & 符号 / 源数据圆形类 | public |
| ISCH_SourcePrimitiveComponentAddOptions | 器件放置选项 | public |
| ISCH_SourcePrimitiveComponentAddResult | 器件放置结果 | public |
| ISCH_SourcePrimitiveComponentAddFromLibraryFileOptions | 从库文件放置器件选项 | public |
| ESCH_SourcePrimitiveComponentCbbNameConflict | 同名复用模块处理策略 | public |
| ISCH_SourcePrimitiveComponentCbbFromFileOptions | 从复用模块文件放置的公共选项 | public |
| ISCH_SourcePrimitiveComponentCbbSymbolFromFileOptions | 从复用模块文件放置模块符号的选项 | public |
| ISCH_SourcePrimitiveComponentCbbSymbolResult | 模块符号放置结果 | public |
| ISCH_SourcePrimitiveComponentCbbCircuitResult | 电路放置结果 | public |
| ESCH_SourcePrimitiveComponentNetFlagType | 网络符号类型 | public |
| ISCH_SourcePrimitiveComponentAddNetFlagOptions | 网络符号放置选项 | public |
| ISCH_SourcePrimitiveComponentUpdateOptions | 器件修改选项 | public |
| ISCH_SourcePrimitiveComponentUpdateAttributeOptions | 器件属性显示与位置修改选项 | public |
| ISCH_SourcePrimitiveComponentUpdateAttributeResult | 器件属性修改结果 | public |
| ISCH_SourcePrimitiveComponentReplaceOptions | 器件替换选项 | public |
| ISCH_SourcePrimitiveComponentRemoveOptions | 器件删除选项 | public |
| ISCH_SourcePrimitiveComponentRemoveResult | 器件删除结果 | public |
| ISCH_SourcePrimitiveComponentGetOptions | 器件查询选项 | public |
| ISCH_SourcePrimitiveComponentPinItem | 器件引脚属性 | public |
| ISCH_SourcePrimitiveComponentDetail | 器件详细属性 | public |
| SCH_SourcePrimitiveComponent | 原理图 & 符号 / 源数据器件类 | public |
| ISCH_SourcePrimitivePolygonAddOptions | 多边形创建选项 | public |
| SCH_SourcePrimitivePolygon | 原理图 & 符号 / 源数据多边形类 | public |
| ISCH_SourcePrimitiveRectangleAddOptions | 矩形创建选项 | public |
| SCH_SourcePrimitiveRectangle | 原理图 & 符号 / 源数据矩形类 | public |
| ISCH_SourcePrimitiveTextAddOptions | 文本创建选项 | public |
| SCH_SourcePrimitiveText | 原理图 & 符号 / 源数据文本类 | public |
| ISCH_SourcePrimitiveWireAddOptions | 导线创建选项 | public |
| ISCH_SourcePrimitiveWireAddResult | 导线创建结果 | public |
| ISCH_SourcePrimitiveWireRemovePinWiresOptions | 引脚走线删除选项 | public |
| ISCH_SourcePrimitiveWireRemovePinWiresResult | 引脚走线删除结果 | public |
| SCH_SourcePrimitiveWire | 原理图 & 符号 / 源数据导线类 | public |
| SCH_Utils | 原理图 & 符号 / 工具类 | public |
| ISCH_PrimitiveObject | 二进制内嵌对象图元 | public |
| ISCH_PrimitiveObjectModifyOptions | 二进制内嵌对象图元修改参数 | public |
| SCH_PrimitiveObject | 原理图 & 符号 / 二进制内嵌对象图元类 | public |
| ISYS_ClientUrlRequestOptions | 外部请求参数 | public |
| SYS_ClientUrl | 系统 / 外部请求类 | public |
| IconProps | 图标配置：通过 URL 或 CSS class 指定图标 |  |
| ButtonProps | 按钮组件：可点击触发的操作按钮 |  |
| ListChildren | 列表项：支持多级嵌套分组 |  |
| InputProps | 输入框组件：支持下拉、搜索、清除、前后缀等多种形态 |  |
| TextProps | 文本组件：静态文本展示 |  |
| StyleProps | 通用样式属性：可被布局容器等组件继承的样式集合 |  |
| FlexProps | 布局容器：灵活的 Flex 布局容器 |  |
| FlexItemProps | Flex 子项：Flex 布局中的单个子元素 |  |
| GridProps | 布局容器：固定列数的网格布局容器 |  |
| GridItemProps | Grid 子项：网格中的单个子元素 |  |
| ListProps | 列表组件：支持多级嵌套、图标、展开的列表 |  |
| CheckBoxProps | 复选框组件：可勾选的状态控件 |  |
| RadioItem | 单选组中的单个选项 |  |
| RadioGroupProps | 单选组组件：一组互斥的单选选项 |  |
| TextAreaProps | 多行文本输入组件 |  |
| SliderProps | 滑杆组件：基于浏览器原生 range 输入 |  |
| ModalProps | 模态弹窗：可拖拽、可调整大小的顶层弹窗 |  |
| DialogProps | 对话框组件：带标题栏、可拖拽缩放的组合弹窗 |  |
| SlotProps | 插槽组件：为父组件提供具名内容占位 |  |
| SelectListItem | 下拉选项：支持多级嵌套分组 |  |
| SelectProps | 下拉选择器：基于输入框的下拉选择控件 |  |
| BoardProps | 分组面板：带标题的可折叠/分组容器 |  |
| ImageProps | 图片组件：展示单张图片 |  |
| ScrollerProps | 滚动组件：虚拟滚动列表，仅渲染可见行 |  |
| ColorPickerProps | 颜色拾取组件：复用 Input color 类型，点击弹出内置固定色板，支持预览/应用/手输/清除/默认/关闭 |  |
| ColumnType | 列数据类型，默认 'text'。决定默认排序类型（sortType）和筛选匹配模式（filterMatchMode） |  |
| Align | 对齐方式 |  |
| FilterMatchMode | 筛选匹配模式 |  |
| ColumnEditTrigger | 编辑触发方式 |  |
| SelectOption | 下拉选项 |  |
| ValidationRule | 校验规则（声明式，纯数据，可序列化） |  |
| SerializablePrimitive | 可序列化纯数据（可跨 BroadcastChannel 结构化克隆）。 编译期拒绝函数 / Date / React 元素等不可序列化值——slotProps 等跨广播字段必须用它。 |  |
| Serializable |  |  |
| BorderConfig | 边框配置 |  |
| RowMetaConfig | 行元数据配置，独立于业务数据（挂在 row.rowMeta 上） |  |
| SelectionConfig | 选择配置 |  |
| SortOrder | 排序方向 |  |
| SortState | 排序状态 |  |
| SortingConfig | 排序配置 |  |
| FilteringConfig | 筛选配置 |  |
| InputEditConfig |  |  |
| NumberEditConfig |  |  |
| SelectEditConfig |  |  |
| TextareaEditConfig |  |  |
| CheckboxEditConfig |  |  |
| ColumnEditConfig | 五种编辑器类型配置 |  |
| EditingConfig | 编辑配置 |  |
| CellContentType | 剪贴板单元格内容类型（决定粘贴时的解析策略） |  |
| ClipboardCellData | 剪贴板单元格数据 |  |
| CellCoord | 单元格坐标（rowKey + colKey 定位一个单元格） |  |
| ClipboardConfig | 剪贴板配置 |  |
| KeyboardConfig | 键盘导航配置 |  |
| VirtualScrollConfig | 虚拟滚动配置 |  |
| ColumnResizeConfig | 列宽拖拽配置 |  |
| DragSortConfig | 拖拽排序配置 |  |
| FixedColumnConfig | 固定列配置（也可通过 ColumnDef.fixed 逐列声明） |  |
| CustomHeaderConfig | 自定义表头配置（列可见性管理） |  |
| DataChangeType | 数据变更类型 |  |
| CheckChangeDetail | 勾选变更详情 |  |
| ComponentPropsMap | 组件名 → Props 类型映射 作为 createComponent 泛型约束的唯一来源 新增组件：在此加一行（其余环节自动从本映射派生） |  |
| ISYS_DialogShowInputOptions | 输入窗口附加属性 | public |
| ISYS_DialogSelectOption | 选择窗口选项 | public |
| SYS_Dialog | 系统 / 对话框类 | public |
| ISYS_UserInfo | 用户信息 | public |
| SYS_Environment | 系统 / 运行环境类 | public |
| ESYS_ProgressBarAction | 进度条事件操作类型 | public |
| ISYS_ProgressBarEventProps | 进度条事件参数 | public |
| SYS_Event | 系统 / 事件类 | public |
| ISYS_ExternalApiHelp | 扩展注入的上层接口 Help 元数据 | public |
| SYS_ExternalApi | 外部接口注入管理类 | public |
| ISYS_FileManagerDocumentFootprintSourceItem | 文档封装源码项 | public |
| ISYS_FileManagerCbbFileOptions | 复用模块文件参数 | public |
| ESYS_ImportProjectImportOption | 导入工程导入选项 | public |
| ESYS_ImportProjectViaSolderMaskExpansion | 导入工程过孔阻焊扩展 | public |
| ESYS_ImportProjectBoardOutlineSource | 导入工程板边框来源 | public |
| ESYS_ImportProjectSchematicObjectStyle | 导入工程原理图图元样式 | public |
| ISYS_FileManagerImportProjectOptions | 导入工程导入参数 | public |
| ISYS_FileManagerImportProjectSaveToNewProject | 导入工程保存位置：新建工程 | public |
| ISYS_FileManagerImportProjectSaveToExistingProject | 导入工程保存位置：已有工程 | public |
| ISYS_FileManagerImportProjectSaveToOfflineClient | 导入工程保存位置：离线客户端本地路径 | public |
| TSYS_FileManagerImportProjectSaveTo | 导入工程保存位置 | public |
| ISYS_FileManagerLibrariesImportOptions | 导入工程库导入配置 | public |
| ESYS_LibraryFileImportMode | 库文件导入方式（条目级） | public |
| ILIB_LibraryFileImportResult | 库文件导入结果 | public |
| SYS_FileManager | 系统 / 文件管理类 | public |
| ISYS_FileSystemFolderFileItem | 文件夹读取结果项 | public |
| ISYS_FileSystemFileList | 文件系统文件路径 | public |
| SYS_FileSystem | 系统 / 文件系统交互类 | public |
| SYS_FontManager | 系统 / 字体管理类 | public |
| SYS_FormatConversion | 系统 / 格式转换（Chameleon）类 | public |
| ISYS_HeaderMenuSub2MenuItem | 顶部三级菜单项 | public |
| ISYS_HeaderMenuSub1MenuItem | 顶部二级菜单项 | public |
| ISYS_HeaderMenuTopMenuItem | 顶部一级菜单项 | public |
| ISYS_HeaderMenus | 顶部菜单项 | public |
| ISYS_HeaderMenuRemoveSystemMenuItemOptions | 移除系统顶部菜单项参数 | public |
| ESYS_HeaderMenuEnvironment | 顶部菜单环境 | public |
| ISYS_HeaderMenuInsertSystemMenuItemOptions | 插入系统顶部菜单项参数 | public |
| SYS_HeaderMenu | 系统 / 顶部菜单类 | public |
| ISYS_HelpData | lc-build 生成的 API jsonSchema（d.ts 的 JSON 形态） | public |
| ISYS_HelpClassSummary | 由 help 查询返回的类摘要 | public |
| ISYS_HelpAudienceEntry | 受众推荐条目（对应 `@recommendedFor` / `@notRecommendedFor` 标签） | public |
| ISYS_HelpMethodDetail | Help 查询返回的方法详情 | public |
| SYS_Help | Help 渐进式披露类 | public |
| ISYS_LanguageKeyValuePairs | 语言数据键值对 | public |
| ISYS_MultilingualLanguagesData | 多语言数据 | public |
| SYS_I18n | 系统 / 多语言类 | public |
| ISYS_IFrameOpenOptions | 内联框架窗口打开参数 | public |
| SYS_IFrame | 系统 / 内联框架窗口类 | public |
| SYS_LoadingAndProgressBar | 系统 / 加载与进度条类 | public |
| ESYS_LogType | 日志类型 | public |
| ISYS_LogLine | 日志行 | public |
| ISYS_LogFindAttr | 日志查找附加属性 | public |
| ISYS_LogFindCondition | 日志查找条件 | public |
| SYS_Log | 系统 / 日志类 | public |
| ISYS_MathPolygonWithHoles | 带孔洞的多边形 | public |
| TSYS_MathPolygonGroup | 多边形组 | public |
| TSYS_MathPolygonInput | 多边形输入类型 | public |
| ISYS_MathBBox | BBox（最小外接矩形） | public |
| SYS_Math | 系统 / 数学计算类 | public |
| ESYS_ToastMessageType | 吐司消息类型 | public |
| ESYS_BottomPanelTab | 底部面板标签页 | public |
| SYS_Message | 系统 / 消息通知类 | public |
| SYS_MessageBox | 系统 / 消息框类 | public |
| ISYS_MessageBusTask | 消息总线任务 | public |
| SYS_MessageBus | 系统 / 消息总线类 | public |
| ESYS_LeftPanelTab | 左侧面板标签页 | public |
| ESYS_RightPanelTab | 右侧面板标签页 | public |
| SYS_PanelControl | 系统 / 面板控制类 | public |
| ISYS_RightClickMenuItem | 右键菜单项 | public |
| SYS_RightClickMenu | 系统 / 右键菜单类 | public |
| SYS_Setting | 系统 / 设置类 | public |
| TSYS_ShortcutKeys | 快捷键按键 | public |
| ESYS_ShortcutKeyEffectiveEditorDocumentType | 快捷键生效页面范围 | public |
| ESYS_ShortcutKeyEffectiveEditorScene | 快捷键生效场景范围 | public |
| ISYS_ShortcutKeyData | 快捷键数据 | public |
| SYS_ShortcutKey | 系统 / 快捷键类 | public |
| SYS_Storage | 系统 / 存储类 | public |
| SYS_Timer | 系统 / 定时器类 | public |
| SYS_ToastMessage | 系统 / 吐司消息类 | public |
| ISYS_ToolNetlistSource | 网表来源（其它工程） | public |
| ISYS_ToolNetlistComparisonItem | 网表对比差异项 | public |
| TSYS_ComparisonErrorCode | 对比失败错误码 | public |
| ISYS_ComparisonResponse | 对比响应返回结果 | public |
| ISYS_ToolPcbSource | PCB 来源（其它工程） | public |
| ISYS_ToolPcbComparisonOptions | PCB 对比参数 | public |
| SYS_Tool | 系统 / 工具类 | public |
| SYS_Unit | 系统 / 单位类 | public |
| SYS_WebSocket | 系统 / WebSocket 类 | public |
| ESYS_WindowOpenTarget | 打开窗口上下文目标 | public |
| ESYS_WindowEventType | 窗口事件类型 | public |
| ISYS_WindowAddEventListenerOptions | 窗口事件监听参数 | public |
| ISYS_WindowEventListenerRemovableObject | 窗口事件监听可移除对象 | public |
| ESYS_Theme | 主题 | public |
| ISYS_ViewportSize | 视口大小 | public |
| ESYS_StartPageQuickStartItem | 开始页快速启动项 | public |
| SYS_Window | 系统 / 窗口类 | public |
| EDA | 嘉立创 EDA 专业版用户 API 接口 | public |
| eda |  |  |
| ESYS_ApiErrorCode | 扩展 API 错误码 | public |
| SYS_ApiError | 扩展 API 错误 | public |
| ISYS_ExternalApiRegistration | 扩展注入的上层接口注册条目 | public |
| ISYS_ExtensionExternalApiIndex | external API 扁平索引（按命名空间分组） | public |
| ISYS_ExtensionRegisteredExternalApis | 扩展注入的上层接口注册表（按扩展分组） | public |
| ELIB_DeviceJlcLibraryCategory | 嘉立创贴片库类别 | public |
