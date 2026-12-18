from pathlib import Path
from zipfile import ZipFile,ZIP_DEFLATED
from lxml import etree as E
from PIL import Image,ImageDraw,ImageFont
import hashlib,json,math
root=Path.cwd();w=root/'软著申请/工作记录/结构修订';ref=next((root/'软著申请/参考资料').rglob('设计说明书.docx'));z=ZipFile(ref);ns={'w':'http://schemas.openxmlformats.org/wordprocessingml/2006/main','a':'http://schemas.openxmlformats.org/drawingml/2006/main','r':'http://schemas.openxmlformats.org/officeDocument/2006/relationships','wp':'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'}
x=E.fromstring(z.read('word/document.xml'));ps=x.findall('w:body/w:p',ns)
(w/'artifact.md').write_text('Reference: '+str(ref)+'\nSHA256: '+hashlib.sha256(ref.read_bytes()).hexdigest()+'\n保留全部十三章标题、三组子系统层级、三段算法示例、两张表、四个节及页边距、字号、样式、页眉页脚。正文逐段替换，子功能名称按实际业务对应，所有原图在原段落位置重绘；只修改document.xml和引用图像，其他包部件字节保持不变。原图宽度保留，高度按新图比例调整。渲染：运行时无LibreOffice，待验证。\n',encoding='utf-8')
repl={6:'智慧财管系统V1.0设计说明书',11:'企业财务核算、采购、销售与库存业务分别记录时，容易出现单据重复录入、业务来源难以追溯及账务数据不一致等问题。智慧财管系统面向企业日常管理，将账套、凭证、账簿报表及进销存业务纳入统一的Web应用。系统以岗位权限和业务状态控制操作，以业务来源连接业务单据与财务凭证，提供智能查询及草稿辅助处理，支持业务人员和财务人员协同工作。',13:'系统按使用职责划分为三个功能域，三个功能域共用账套、权限及数据存储：',14:'财务核算模块：包括登录与账套切换、基础资料、凭证处理、账簿报表、往来核销、银行对账、预算及期末结账。',15:'业务与系统管理模块：包括销售、采购、仓库、用户角色、业务来源追溯、备份恢复和参数管理。',16:'智能助手模块：包括自然语言会话、权限过滤、业务数据查询、草稿辅助处理及会话历史管理。',18:'系统采用原生JavaScript、HTML和CSS构建浏览器界面，以Node.js提供HTTP接口，使用内置node:sqlite管理本地SQLite数据库。业务模块与余额、库存、锁定等公共服务分层组织。用户角色、账套访问范围及业务状态共同约束操作；业务来源记录支持单据与凭证追溯。智能助手复用现有业务接口，以当前用户身份执行查询和允许的草稿操作，不绕过权限和审计。',20:'软件运行环境包括计算机硬件及计算机软件两部分：',21:'（1）计算机硬件',22:'使用可运行Node.js及现代浏览器的个人计算机或服务器，配备键盘、鼠标和显示器。数据库、附件及备份所需磁盘空间随业务量增长；局域网部署需配置网络连接。具体CPU、内存及磁盘容量应结合实际数据规模验证，不将未经测试的硬件规格作为最低要求。',24:'后端计算与存储：Node.js 22.5.0及以上版本，需支持node:sqlite；使用本地SQLite数据库，无需另外安装数据库服务。',25:'业务操作端：使用现代浏览器访问应用，通过HTML、CSS和JavaScript实现页面交互。',26:'服务端操作系统：当前项目在Windows环境维护；其他操作系统的兼容性需实机验证。',27:'外部服务：基础账务功能可在本机或内网运行；智能助手需配置模型服务地址、模型名与密钥，并具备访问模型接口的网络条件。',29:'系统采用浏览器与Node.js服务端连接的部署结构。服务端负责静态资源、认证、HTTP路由与业务处理；SQLite数据库、附件和备份位于本地data目录。智能助手由服务端调用可配置的外部模型接口，浏览器不直接持有模型密钥。物理部署关系如下图所示。',35:'系统围绕财务核算、业务与系统管理、智能助手三个功能域组织。各域通过HTTP路由访问公共认证、账套控制和业务服务，底层统一使用SQLite存储。框架图展示职责划分，不代表三个独立部署的应用。',38:'总体流程分为日常业务处理与智能助手辅助两条路径。用户登录后选择账套，业务请求经过权限、参数及状态校验后调用模块和数据库。智能助手将用户问题与可用工具发送至模型，收到工具调用后复用既有HTTP接口，并将结果回传模型及用户；查询和写入仍受当前岗位权限约束。',41:'财务人员在当前账套内维护基础资料和期初余额，进行制单、提交、审核与记账，之后查询账簿和报表。结账前进行期间检查，发现问题后返回相关业务环节处理。',43:'业务人员维护销售、采购和仓库单据，按业务状态推进收发货及结算，财务人员通过业务来源追溯相关凭证。管理人员负责用户权限与备份等系统功能；具体操作由当前角色能力控制。',46:'财务核算模块功能设计',47:'本模块服务于会计、出纳及财务负责人，围绕账套与会计期间组织业务。界面提供列表、表单、状态提示及报表，服务端执行账套访问控制和操作校验。',48:'系统登录、账套选择与登出',49:'用户输入账号和密码后，服务端校验密码散列及用户状态，建立会话并返回用户可访问的账套。登录失败时返回错误提示；登录成功后选择账套进入工作区。系统通过用户管理维护账号，不提供公众自助注册。退出时销毁会话，后续访问需重新登录。',51:'工作台与账务数据展示',52:'浏览器进入工作区后，根据当前账套及岗位显示功能菜单和业务数据。用户进入凭证、余额或报表页面时发起查询，服务端仅返回权限范围内的数据。账套切换后重新加载相应页面，避免将不同账套的数据合并展示。',53:'账簿与期间数据查询',54:'用户指定会计期间、科目等条件查询总账、明细账及科目余额。余额服务汇总期初余额与已记账凭证发生额，计算期末余额并返回页面。查询结果支持追溯凭证和导出；未记账草稿不应作为已记账发生额汇入账簿。',56:'凭证录入、审核与记账',57:'用户录入凭证日期、摘要、科目及借贷分录，服务端检查账套、期间、分录和权限后保存草稿。凭证提交后由具备审核权限的人员处理，审核与记账遵守岗位分离及状态规则。记账后的凭证按规定执行冲销或更正，不能作为普通草稿直接修改。',58:'凭证附件上传与查阅',59:'附件模块将上传文件与凭证关联，保存附件元数据及文件位置。用户在凭证页面查看附件清单并按权限下载。上传失败时页面提示原因；附件文件与数据库记录应一同纳入备份范围。',63:'基础资料维护与更新',64:'系统维护会计科目、往来单位、部门、员工和项目等核算资料。用户在当前账套中查询或修改资料，服务端执行参数、权限及业务关联校验。保存成功后刷新列表，相关资料可被凭证分录、业务单据和辅助核算引用。',67:'往来结算与账龄分析',68:'系统按往来单位及业务记录维护应收应付与结算信息。用户查询未结项目，登记符合条件的核销记录，并查看账龄分析。往来结果用于追踪欠款及付款进度，核销处理需保持与关联凭证和业务单据一致。',69:'银行对账与资金核对',70:'资金模块维护银行账户、银行流水和勾对关系，支持导入流水并与账务记录匹配。用户查看未达项及余额调节信息，核对异常后再完成相关资金处理；现金盘点记录用于辅助现金账实核对。',72:'业务与系统管理模块功能设计',73:'本模块服务于销售、采购、仓管及系统管理岗位。业务单据按模块分工处理，业务来源与凭证关系用于财务追溯，岗位权限限制可执行的操作。',74:'业务岗位登录与权限控制',75:'所有岗位使用同一登录入口。系统基于角色能力集合及用户账套权限控制菜单和接口访问。停用账号不能建立正常会话；缺少操作能力的请求由服务端拒绝。退出登录后清理当前会话。',78:'销售业务管理与展示',79:'销售模块覆盖商品、报价、订单、发货、销售发票、收款和贷项业务。用户按单据状态查看和处理业务，各环节执行数据完整性、权限及关联校验。相关业务通过业务来源与会计凭证关联，支持后续收款与应收跟踪。',81:'用户与角色管理',82:'具备管理权限的人员维护用户信息、账号状态、岗位角色及账套访问范围。系统以角色为基础提供能力集合，并合并用户在指定账套中的权限配置。权限变更后，服务端在后续请求中按当前权限进行判断。',83:'采购业务与单据追踪',84:'采购模块管理物料、采购订单、收货、采购发票、付款及贷项记录。用户在当前账套下选择供应商和物料并录入明细，按业务流程推进单据状态。采购收货及相关仓储业务与库存记录衔接，采购发票与付款用于后续应付核算及业务追溯。',87:'业务来源与财务凭证追溯',88:'业务来源记录保存业务类型、来源单据及财务关联信息。用户查询采购或销售等业务时，可结合来源记录与凭证关联检查财务处理情况。业务处理与记账的状态应分别理解，业务单据存在并不等于凭证已记账。',89:'业务参数与科目映射管理',90:'销售与采购模块提供业务资料及相关配置。具备配置能力的人员维护业务使用的商品、物料、税率和科目映射等信息。业务单据生成与财务衔接时使用这些参数；配置变更前应核查其对后续单据的影响。',91:'仓库与库存管理',92:'仓库模块维护仓库、入库、出库、库存流水和库存余额。库存服务按账套、仓库和物料更新数量及成本，出库前检查是否存在库存不足。流水记录保留来源单据及变动后快照，为盘查和业务追溯提供依据。',97:'会计期间锁定与结账控制',98:'系统按会计期间检查是否允许业务修改，锁定服务统一判断指定日期的锁定状态。财务负责人完成结账检查后执行期间结账；需要调整时按权限执行重新打开期间等操作。锁定期间内不满足规则的写入请求返回错误，避免已结期间数据被普通业务操作改变。',100:'数据备份与恢复',101:'备份模块提供备份列表、创建备份、下载和恢复接口，并通过权限限制访问。管理员在恢复前核实备份文件、账套及时间点，并保留当前数据副本。数据库与附件具有独立文件存储位置，恢复后需核对凭证和附件关联。',105:'智能助手模块功能设计',106:'自然语言会话',107:'用户在智能助手面板输入问题，浏览器将会话请求发送给服务端。服务端读取当前用户身份和模型配置，构造系统提示词及工具清单并调用外部模型。模型返回普通文本时直接形成回复；需要业务查询时进入工具调用流程。',109:'业务数据智能查询',110:'智能助手支持查询科目、凭证、试算平衡、应收账龄、销售订单、采购订单、库存及资金相关信息。服务端把工具映射为现有接口，以当前用户身份调用并执行原有权限校验。查询结果再送回模型生成回复，不通过直接读写数据库绕过业务边界。',113:'单据草稿辅助生成',114:'在具备对应能力时，助手可辅助创建凭证草稿、采购订单或销售报价。涉及科目、客户、供应商及物料时先查询相关标识，再调用现有写入接口。创建凭证仍需满足借贷平衡等业务校验；助手生成结果应由业务人员复核并按正常流程提交和审核。',117:'草稿修改与作废控制',118:'助手提供凭证草稿、采购订单草稿及销售报价草稿的修改或作废工具。工具根据用户能力过滤，并复用现有接口执行状态检查。已审核或已记账对象不能作为普通草稿由助手直接修改；校验失败时返回业务错误，用户需改正输入或使用相应的正式处理流程。',119:'会话历史与结果反馈',120:'系统提供助手历史查询与清空接口，便于用户查看此前问题和回复。工具执行结果作为模型后续推理依据，最终以自然语言反馈。模型配置缺失、网络异常或调用失败时显示错误信息；助手故障不应被表述为账务操作成功。',125:'1. 金额精度归一算法（顺序计算结构）',126:'公共工具round2将输入转换为数值，结合Number.EPSILON后按百分位四舍五入，为金额及库存服务提供统一计算方法。以下为server/util.js中的实际函数；该处理属于浮点数归一，不等同于任意精度十进制计算。',139:'2. 已记账发生额汇总算法（条件筛选与分组结构）',140:'余额服务按账套、期间及posted状态筛选凭证，将借方和贷方分录分别累加并按科目分组。结果经round2归一后存入Map，用于账簿及余额计算。以下为server/services/balance.js中postedMovement的实际实现。',153:'3、库存不足拦截与结存更新算法（循环与条件分支结构）',154:'库存服务在调用方事务内逐项处理库存变动，按账套、仓库、物料读取当前结存，计算出入库数量增量；当出库超过可用数量时抛出业务错误。通过检查后记录库存流水并更新结存。以下摘录server/services/stock.js中的数量检查及结存计算逻辑。',168:'内部通信接口：浏览器通过HTTP请求访问Node.js服务端，服务端使用路由表匹配请求方法和路径。接口结合会话、账套及岗位能力校验后进入业务模块。下表列示核心接口及职责。',170:'模型调用接口：智能助手通过服务端调用可配置的模型服务，默认使用DeepSeek兼容的对话接口及function calling。配置优先级为环境变量、配置文件、默认值；密钥仅在服务端读取，不在文档或浏览器页面公开。',174:'1.业务完整性测试：在独立测试账套执行server/test/verify.js、verify-sale.js及verify-purchase.js，核对凭证、余额、财务报表、销售和采购流程。预期结果应与配套测试账套标准答案逐项对照。',175:'2.权限与界面测试：使用不同岗位账号检查账套访问、菜单、接口权限及制单审核分离，结合server/test/ui-smoke.js检查关键页面。重点验证越权请求被拒绝、退出后不能继续访问受限接口。',176:'3.容错与恢复测试：在隔离副本验证借贷不平、锁定期间写入、库存不足、模型不可用、附件异常及备份恢复场景；并对多人同时处理同一单据进行冲突测试。以上为测试计划，不代表本次文档修订已执行这些测试。',179:'系统对账号或密码错误、未登录、无操作权限、参数不完整、凭证借贷不平、业务状态不符、期间锁定和库存不足等情况返回错误。HTTP层通过统一错误响应向浏览器传递状态及说明。智能助手配置缺失或模型调用失败时返回相应错误，不能把失败请求显示为已成功入账。用户应根据提示修正输入、切换正确账套或联系有权限的人员处理。',182:'对于网络或界面异常，先检查服务状态与网络，再刷新页面或重新登录；对于写入请求，应先查询单据是否已生成，避免重复提交。业务校验失败时按提示修正资料或走授权流程。数据库或文件损坏时，在停止相关写入并保留现场副本后，使用核实过的备份恢复，同时检查附件目录及业务关联。模型异常时检查配置和网络，暂时使用正常业务页面完成操作。',184:'定期备份app/data中的数据库、附件及必要业务文件，记录备份时间并验证可恢复性。维护Node.js运行环境、账号权限和模型配置，妥善保护服务端密钥。版本升级或表结构调整前建立独立备份，在测试副本验证账套、凭证、余额及进销存流程，再应用到正式环境。系统维护不得将演示账套和示例人员视为实际著作权人资料。'}
# Actual algorithm snippets, placed in the template's existing code slots.
def src(p):return (root/p).read_text(encoding='utf-8-sig')
a=src('app/server/util.js');a=a[a.index('export function round2'):];a=a[:a.index('\n}')+2]
b=src('app/server/services/balance.js');b=b[b.index('export function postedMovement('):];b=b[:b.index('\n}')+2]
c=src('app/server/services/stock.js');c=c[c.index('    const qty ='):c.index('    // 先写流水')]
for start,end,code in [(128,138,a),(142,152,b),(156,166,c)]:
 lines=code.splitlines();slots=end-start+1
 for j in range(slots):repl[start+j]='\n'.join(lines[j::slots]) if False else ''
 # Preserve sequence, use one or two source lines per existing paragraph.
 for j in range(slots):repl[start+j]='\n'.join(lines[j*len(lines)//slots:(j+1)*len(lines)//slots])
def put(p,text):
 ts=p.findall('.//w:t',ns)
 if ts:
  ts[0].text=text
  for t in ts[1:]:t.text=''
 else:
  r=E.SubElement(p,'{'+ns['w']+'}r');E.SubElement(r,'{'+ns['w']+'}t').text=text
for i,t in repl.items():put(ps[i],t)
# Native template tables, same row/column counts.
tables=x.findall('w:body/w:tbl',ns)
rows0=[['HTTP方法与路径','所在模块','核心业务职责'],['POST /api/auth/login','server/index.js','校验账号密码并建立会话'],['GET /api/voucher','modules/voucher.js','查询当前账套的凭证'],['GET /api/ledger/trial-balance','modules/ledger.js','查询试算平衡及余额'],['GET /api/sale/orders','modules/sale.js','查询销售订单'],['GET /api/purchase/orders','modules/purchase.js','查询采购订单'],['GET /api/warehouse/stock','modules/warehouse.js','查询库存结存'],['POST /api/assistant/chat','modules/assistant.js','处理对话及工具调用'],['POST /api/backup/restore','modules/backup.js','按权限执行备份恢复']]
rows1=[['函数名','所在模块','功能说明'],['createSession','server/auth.js','创建随机会话令牌并记录有效期'],['getSession','server/auth.js','获取有效会话'],['destroySession','server/auth.js','销毁指定会话'],['getCaps','server/auth.js','合并角色与账套权限'],['round2','server/util.js','将数值按两位小数归一'],['openingByAccount','services/balance.js','按科目汇总启用期初余额'],['postedMovement','services/balance.js','按期间汇总已记账发生额'],['accountBalance','services/balance.js','计算科目期初、本期及期末余额'],['applyStockMoves','services/stock.js','检查库存并记录流水和结存'],['assertNotLocked','services/lock.js','拒绝锁定日期内的受限操作']]
for table,rows in zip(tables,[rows0,rows1]):
 for tr,vals in zip(table.findall('w:tr',ns),rows):
  for cell,val in zip(tr.findall('w:tc',ns),vals):
   pp=cell.findall('w:p',ns);put(pp[0],val)
   for p in pp[1:]:put(p,'')
# Diagrams correspond one-for-one to all source figure positions.
flow={30:('系统物理结构',['浏览器业务工作站','HTTP请求 / 静态资源','Node.js服务与权限校验','SQLite数据库 / 附件 / 备份','外部模型服务（智能助手按需调用）']),36:('系统框架',['智慧财管系统 V1.0','财务核算 / 业务与系统管理 / 智能助手','凭证账簿 / 销采库存 / 查询与草稿','HTTP路由 / 会话 / 账套权限','余额 / 库存 / 期间锁定服务','SQLite及本地文件']),39:('系统日常业务总流程',['登录并选择账套','进入财务或业务模块','提交查询或业务操作','权限、参数及状态是否通过？','调用业务服务并读取或写入数据','返回结果并刷新页面']),40:('智能助手总流程',['用户输入问题','按用户能力筛选工具','调用模型并接收工具请求','工具及业务校验是否通过？','复用HTTP接口并回传工具结果','生成答复并记录会话']),42:('财务核算流程',['建账与基础资料','凭证录入并提交','审核与记账','结账检查是否通过？','查询账簿与财务报表','执行期间结账']),44:('业务协同流程',['选择销售、采购或仓库模块','维护业务单据','处理收发货及结算','权限及业务状态是否通过？','记录业务来源与财务关联','查询单据及关联凭证'])}
def f(i,title,nodes):flow[i]=(title,nodes)
f(50,'登录与账套选择',['输入账号及密码','服务端验证账号状态与密码','认证是否通过？','创建会话并返回账套列表','选择账套进入工作区','退出时销毁会话'])
f(55,'账簿及期间数据查询',['选择账套与期间','输入科目及查询条件','是否具备查询权限？','汇总期初与已记账发生额','计算余额并返回账簿','展示、追溯或导出'])
f(57,'凭证处理',['录入凭证与借贷分录','保存并提交凭证','参数、权限和期间是否通过？','由审核岗位审核','执行记账操作','更新凭证状态并供账簿查询'])
f(62,'附件管理',['打开凭证附件区域','选择并上传文件','附件及访问检查是否通过？','保存文件及关联记录','返回附件清单','查看或下载附件'])
f(65,'基础资料维护',['选择资料类型','读取当前账套资料','新增或编辑资料','参数与业务约束是否通过？','保存资料','刷新列表并供业务引用'])
f(68,'往来结算与账龄',['选择往来单位','查询应收应付及未结项目','录入结算核销信息','金额及关联校验是否通过？','保存核销记录','查询余额与账龄结果'])
f(71,'银行对账',['选择银行账户','导入银行流水','查询流水与账务记录','匹配条件是否满足？','登记勾对关系','查看未达项与余额调节'])
f(76,'业务岗位权限',['输入账号与密码','校验会话及账号状态','选择可访问账套','是否具有操作能力？','执行授权业务接口','退出并销毁会话'])
f(80,'销售管理',['维护客户及商品','报价与订单处理','发货及销售发票','业务校验是否通过？','登记收款或贷项','查询业务来源与财务关联'])
f(85,'用户及采购业务管理',['登录并选择管理功能','用户维护或采购业务录入','读取对应角色能力','权限及参数是否通过？','保存用户配置或采购单据','刷新记录并按权限继续处理'])
f(88,'业务凭证追溯',['选择来源业务单据','读取业务来源记录','是否存在凭证关联？','定位关联会计凭证','查询凭证及处理状态','核对业务与财务结果'])
f(90,'业务参数配置',['进入业务配置页面','读取资料及科目映射','编辑参数与关联科目','权限及参数是否通过？','保存配置','后续单据使用相应参数'])
f(95,'库存变动',['录入出入库单据','读取仓库物料结存','出库数量是否充足？','计算变动后数量和成本','在事务内写流水及结存','返回结果并查询库存'])
f(99,'期间锁定与结账',['选择会计期间','执行结账前检查','检查结果是否通过？','按权限执行结账','锁定服务限制期间修改','需要调整时按权限重新打开'])
f(104,'备份与恢复',['进入备份管理','选择创建、下载或恢复','权限及文件校验是否通过？','执行备份或恢复流程','记录处理结果','核对数据与附件关联'])
f(108,'自然语言会话',['用户输入问题','读取当前身份与模型配置','模型配置是否可用？','发送消息及可用工具','获取回复或工具调用','显示答复并保存历史'])
f(111,'智能数据查询',['识别用户查询意图','确定查询工具及参数','用户是否具有工具权限？','复用现有GET接口','将查询结果返回模型','生成自然语言回复'])
f(115,'草稿辅助生成',['识别制单意图','查询相关科目及业务对象','用户是否具备写入能力？','调用草稿创建接口','执行业务校验并保存草稿','反馈编号并由用户复核'])
f(118,'草稿修改与作废',['查询待操作单据','核对对象及目标状态','权限与草稿状态是否通过？','调用修改或作废接口','保存处理结果','返回结果并由用户核实'])
f(123,'会话历史与反馈',['进入助手面板','请求历史会话','身份及账套校验是否通过？','读取并展示历史消息','需要时发起清空请求','显示结果或错误提示'])
font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',27);small=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',23);titlefont=ImageFont.truetype('C:/Windows/Fonts/msyhbd.ttc',33)
def diagram(title,nodes,path):
 im=Image.new('RGB',(1300,1020),'white');dr=ImageDraw.Draw(im)
 dr.text((650,38),title,font=titlefont,fill='#182b40',anchor='mm')
 def box(y,txt,decision=False):
  if decision:dr.polygon([(650,y-43),(990,y),(650,y+43),(310,y)],fill='#fff4d6',outline='#8b6f30',width=3)
  else:dr.rounded_rectangle((310,y-39,990,y+39),radius=12,fill='#edf3f8',outline='#46637d',width=3)
  dr.text((650,y),txt,font=font,fill='#142a3f',anchor='mm')
 def arrow(a,b):
  dr.line([a,b],fill='#526475',width=3);dx=b[0]-a[0];dy=b[1]-a[1];L=max(1,math.hypot(dx,dy));ux=dx/L;uy=dy/L;dr.polygon([b,(b[0]-13*ux+6*uy,b[1]-13*uy-6*ux),(b[0]-13*ux-6*uy,b[1]-13*uy+6*ux)],fill='#526475')
 for j,node in enumerate(nodes):
  y=140+j*143;decision='？' in node;box(y,node,decision)
  if j:arrow((650,y-104),(650,y-44))
  if decision:
   dr.text((676,y+60),'是',font=small,fill='#526475');arrow((990,y),(1075,y));dr.text((1030,y-25),'否',font=small,fill='#875f35');dr.rounded_rectangle((1080,y-55,1280,y+55),radius=8,fill='#fff0ed',outline='#ab6559',width=2);dr.text((1180,y),'提示原因\n修正后重试',font=small,fill='#774238',anchor='mm',align='center')
 dr.text((650,990),'智慧财管系统 V1.0',font=small,fill='#617283',anchor='mm');im.save(path)
rels=E.fromstring(z.read('word/_rels/document.xml.rels'));relmap={r.get('Id'):r.get('Target') for r in rels};patch={};figure_manifest=[]
for i,(title,nodes) in flow.items():
 for j,blip in enumerate(ps[i].findall('.//a:blip',ns)):
  rid=blip.get('{'+ns['r']+'}embed');target='word/'+relmap[rid];path=w/f'图_{i}_{j}.png';diagram(title,nodes,path)
  # Reused source media have the same conceptual flow or are shared by the reference.
  
  if target in patch:
   target='word/media/finance_extra.png';newrel=E.SubElement(rels,'{http://schemas.openxmlformats.org/package/2006/relationships}Relationship');newrel.set('Id','rIdFinanceExtra');newrel.set('Type','http://schemas.openxmlformats.org/officeDocument/2006/relationships/image');newrel.set('Target','media/finance_extra.png');blip.set('{'+ns['r']+'}embed','rIdFinanceExtra')
  if target.endswith('.jpeg'):
   import io
   buf=io.BytesIO();Image.open(path).save(buf,format='JPEG',quality=95);patch[target]=buf.getvalue()
  else:patch[target]=path.read_bytes()
  figure_manifest.append({'paragraph':i,'title':title,'media':target})
  for extent in ps[i].findall('.//wp:extent',ns):extent.set('cy',str(int(int(extent.get('cx'))*1020/1300)))
  for extent in ps[i].findall('.//a:xfrm/a:ext',ns):extent.set('cy',str(int(int(extent.get('cx'))*1020/1300)))
# Retain all original parts except targeted document text and figure media.
for t in x.findall('.//w:t',ns):
 if t.text and '救援队员个人模块功能设计' in t.text:t.text=t.text.replace('救援队员个人模块功能设计','财务核算模块功能设计')
patch['word/_rels/document.xml.rels']=E.tostring(rels,xml_declaration=True,encoding='UTF-8',standalone=True)
patch['word/document.xml']=E.tostring(x,xml_declaration=True,encoding='UTF-8',standalone=True)
out=root/'软著申请/产出成果/设计说明书.docx'
with ZipFile(out,'w',ZIP_DEFLATED) as o:
 for name in z.namelist():o.writestr(name,patch.get(name,z.read(name)))
 for name in patch:
  if name not in z.namelist():o.writestr(name,patch[name])
(w/'图示清单.json').write_text(json.dumps(figure_manifest,ensure_ascii=False,indent=2),encoding='utf-8')
# Fidelity checks.
orig=E.fromstring(z.read('word/document.xml'));assert len(orig.findall('.//w:sectPr',ns))==len(x.findall('.//w:sectPr',ns))
assert len(orig.findall('.//w:drawing',ns))==len(x.findall('.//w:drawing',ns))
text=''.join(x.itertext())
for s in ['救援','教官','队员','微信','体征','阿里云','Coze']:assert s not in text,s
zz=ZipFile(out);changed=[n for n in z.namelist() if z.read(n)!=zz.read(n)];assert all(n in patch for n in changed)
print(json.dumps({'output':str(out),'figure_occurrences':len(figure_manifest),'unique_figures':len(patch)-1,'changed_parts':len(changed)},ensure_ascii=False))
