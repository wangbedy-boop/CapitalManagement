from pathlib import Path
from docx import Document
from docx.shared import Pt,Cm
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
import re,json,hashlib
root=Path.cwd(); work=root/'软著申请/工作记录'; out=root/'软著申请/产出成果';out.mkdir(exist_ok=True)
files=sorted([p for p in (root/'app').rglob('*') if p.suffix in ['.js','.mjs','.html','.css'] and 'data' not in p.parts])
# Read complete first-party source and supporting text; keep inventory for traceability.
texts={str(p.relative_to(root)):p.read_text(encoding='utf-8-sig') for p in files}
for p in root.rglob('*.md'):
 if '工作记录' not in p.parts: p.read_text(encoding='utf-8-sig')
prod={k:v for k,v in texts.items() if '/test/' not in k.replace('\\','/') and not k.endswith('_probe_user.mjs')}
count=sum(len(v.splitlines()) for v in prod.values())
(work/'源码清单.json').write_text(json.dumps([{'file':k,'lines':len(v.splitlines()),'sha256':hashlib.sha256(v.encode()).hexdigest()} for k,v in prod.items()],ensure_ascii=False,indent=2),encoding='utf-8')
features='''智慧财管系统面向企业财务核算及采购、销售、仓库协同管理，采用浏览器作为操作入口。系统支持建立和切换多个账套，维护会计科目、客户、供应商、部门、员工及项目等基础资料，录入期初余额并进行建账检查，为日常核算提供统一的数据基础。
凭证管理支持凭证录入、提交、审核、记账、作废及更正处理，关联附件和业务来源，结合岗位权限控制各环节操作。账簿与报表模块提供总账、明细账、科目余额及财务报表查询，并提供数据导出能力。往来管理支持应收应付跟踪与结算核销，资金管理支持银行流水导入、勾对及现金盘点，使业务记录与会计核算相互衔接。
销售管理覆盖商品资料、报价、订单、发货、销售发票、收款和贷项处理；采购管理覆盖采购订单、收货、采购发票、付款及退货贷项等业务；仓库管理支持仓库资料、入库、出库、库存余额与库存流水查询。系统通过业务来源和凭证关联记录连接业务单据与财务处理，为追溯交易过程提供依据。
期末处理提供会计期间管理、结账与相关检查，同时设置预算、税率及周期凭证等辅助功能。系统管理提供用户与角色管理、账套访问控制、操作记录、附件管理及备份恢复。财务负责人、会计、出纳、销售、采购和仓管等岗位依据能力集合使用相应功能。智能助手提供会话和历史记录接口，在配置外部模型服务后辅助用户查询与操作。核心账务数据保存在本地SQLite数据库中，基础业务界面通过本机或局域网浏览器访问。'''
tech='系统采用浏览器、Node.js服务端和SQLite数据库组成的分层结构，前端使用原生JavaScript、HTML和CSS，后端采用ES模块组织路由与业务逻辑。通过角色能力集合、账套访问控制和会计期间检查约束操作；以业务来源关联业务单据与凭证，保留操作记录，支持本地数据存储、备份恢复及可配置的智能助手接口。'
def replace(c,s):
 p=c.paragraphs[0]
 if p.runs:
  p.runs[0].text=s
  for r in p.runs[1:]:r.text=''
 else:p.add_run(s)
 for p2 in c.paragraphs[1:]:p2._element.getparent().remove(p2._element)
def unique(row):
 ans=[]
 for c in row.cells:
  if all(c._tc is not x._tc for x in ans):ans.append(c)
 return ans
ref=next((root/'软著申请/参考资料').rglob('软件登记信息表.docx'));d=Document(ref)
values={0:'智慧财管系统',1:'无',2:'V1.0',3:'应用软件',4:'',5:'□已发表  □未发表',6:'',7:'',16:'',17:'可运行Node.js与现代浏览器的个人计算机或服务器；具体硬件配置待实机确认。',18:'Windows（具体版本待确认）',19:'Node.js、SQLite；JavaScript ES模块；具体编辑工具待确认。',20:'Windows；其他平台兼容性待验证。',21:'Node.js 22.5.0及以上（需支持node:sqlite）、现代浏览器。',22:'JavaScript、HTML、CSS、SQL',23:f'{count}行（项目生产源码物理行数，含空行与注释，不含测试脚本及数据文件）',24:'实现财务核算与采购、销售、仓库业务协同，统一账套数据、凭证处理、账簿报表及业务追溯，提高企业日常财务管理效率。',25:'企业财务管理、进销存管理',26:features,27:tech,28:'金融软件',29:''}
for i,v in values.items():
 cs=unique(d.tables[0].rows[i])
 for c in cs[1:]:replace(c,v if c is cs[-1] else '')
for i in [8,9,10]:
 for c in unique(d.tables[0].rows[i]):
  if c.text in ['西南交通大学','12100000450752090P','四川省成都市金牛区二环路北一段111号']:replace(c,'')
for row in d.tables[1].rows[1:]:
 cs=unique(row)
 for j,c in enumerate(cs):
  if j%2==1:replace(c,'')
for prop in ['author','last_modified_by']:setattr(d.core_properties,prop,'')
d.save(out/'软件登记信息表.docx')
manual=Document(root/'软著申请/智慧财管系统V1.0-操作手册.docx')
for p in manual.paragraphs:
 if '著作权人：' in p.text:
  for r in p.runs:r.text=''
  p.add_run('著作权人：')
manual.core_properties.author='';manual.core_properties.last_modified_by='';manual.save(out/'智慧财管系统V1.0-操作手册.docx')
def base(title):
 d=Document();s=d.sections[0];s.page_width=Cm(21);s.page_height=Cm(29.7);s.top_margin=s.bottom_margin=Cm(2);s.left_margin=s.right_margin=Cm(2)
 st=d.styles['Normal'];st.font.name='宋体';st.font.size=Pt(11);st.element.rPr.rFonts.set(qn('w:eastAsia'),'宋体');st.paragraph_format.space_after=Pt(5)
 s.header.paragraphs[0].text='智慧财管系统 V1.0  '+title
 p=s.footer.paragraphs[0];p.alignment=1;f=OxmlElement('w:fldSimple');f.set(qn('w:instr'),'PAGE');p._p.append(f)
 d.core_properties.author='';return d
d=base('设计说明书');d.add_heading('智慧财管系统 V1.0设计说明书',0)
sections=[('一、项目背景与设计目标',features),('二、运行环境与总体架构','系统为本地Web应用。运行环境为支持node:sqlite的Node.js 22.5.0及以上版本及现代浏览器。启动入口为app/server/index.js，默认访问地址为http://127.0.0.1:8787。前端静态资源位于public目录，服务端通过HTTP路由接收请求，业务模块调用服务层和SQLite数据库完成处理。核心业务无需安装第三方运行时依赖；智能助手的外部模型调用需要单独配置服务及网络。\n界面层：public/index.html、style.css及js目录负责导航、表单、列表和交互。接口层：server/index.js负责请求分派、认证及静态文件服务。业务层：server/modules按财务、销售、采购和仓库拆分。公共服务层：server/services提供余额、库存、应收、锁定和导出处理。数据层：server/db.js管理表结构与数据库初始化。'),('三、模块划分与职责',tech),('四、数据库设计','数据库默认保存于app/data/finance.sqlite。账套表company承载核算主体，user与user_company关联用户及可访问账套。account保存会计科目，voucher与voucher_line保存凭证主记录和分录。业务单据通过业务来源记录及凭证关联字段连接财务处理。以下列出实际建表代码中的表名与字段，具体约束以初始化SQL为准。')]
for h,t in sections:
 d.add_heading(h,1)
 for p in t.split('\n'):d.add_paragraph(p)
 if h.startswith('三'):
  for p in sorted((root/'app/server/modules').glob('*.js')):
   txt=p.read_text(encoding='utf-8-sig'); routes=re.findall(r"router\.(get|post|put|delete)\('([^']+)'",txt)
   d.add_heading(p.stem+' 模块',2);d.add_paragraph(txt.splitlines()[0].lstrip('/ ') if txt.startswith('//') else '业务接口模块')
   d.add_paragraph('接口：'+'；'.join(a.upper()+' '+b for a,b in routes))
 if h.startswith('四'):
  db=(root/'app/server/db.js').read_text(encoding='utf-8-sig')
  for name,body in re.findall(r'CREATE TABLE IF NOT EXISTS (\w+)\s*\((.*?)\);',db,re.S):
   d.add_heading(name,2);d.add_paragraph('；'.join(line.strip().rstrip(',') for line in body.splitlines() if line.strip()))
for h,t in [('五、核心处理流程','登录：浏览器提交用户名与密码，服务端验证密码散列及账号状态，建立会话并返回可访问账套。\n凭证：用户填制分录并提交，审核岗位执行审核，记账操作将符合条件的凭证纳入账簿核算。修改、作废及更正操作受状态、权限和期间约束。\n业务协同：销售、采购及仓库模块维护各自业务单据，通过业务来源与凭证关联实现后续财务追溯。\n期末：检查当前期间业务及账务情况后执行结账；锁定及解锁服务控制期间内的后续修改。'),('六、权限与异常处理','系统使用角色到能力集合的映射确定操作权限，同时通过用户与账套关系约束数据访问。会话、权限及业务状态检查在服务端执行。HTTP错误通过统一响应接口返回，前端展示相应提示。审计记录保存关键操作信息。\n备份及恢复由独立模块提供，附件与备份文件分别位于data/attachments和data/backups。部署和恢复时应同时考虑数据库与关联附件的一致性。'),('七、部署与验证设计','在app目录运行node server/index.js启动服务。数据库初始化与默认数据处理由服务端启动逻辑执行。生产部署应配置真实账套及用户资料，并维护模型服务配置。\n项目提供server/test/verify.js、verify-sale.js、verify-purchase.js及ui-smoke.js用于核算、销售、采购及界面检查。本说明书根据当前源码和既有操作手册编写，本次材料整理未运行会改变账套的测试，不声明新的验收结果。')]:
 d.add_heading(h,1)
 for p in t.split('\n'):d.add_paragraph(p)
d.save(out/'设计说明书.docx')
# Exact, complete source listing; no invented code or modified identifiers.
d=base('源代码');st=d.styles['Normal'];st.font.name='Consolas';st.font.size=Pt(8);st.paragraph_format.space_after=Pt(0);st.paragraph_format.line_spacing=1
for idx,(name,txt) in enumerate(prod.items()):
 if idx:d.add_page_break()
 d.add_heading(name,2)
 for line in txt.splitlines():d.add_paragraph(line.expandtabs(2))
d.save(out/'源代码.docx')
(work/'待确认事项.txt').write_text('开发完成日期、发表状态及首次发表日期地点、真实开发硬件和操作系统版本、开发工具需由申请人确认。著作权人和申请人信息留空。源代码为完整生产源码，未按前后页节选。原始文件未覆盖。\n源码统计：'+str(count)+'行。',encoding='utf-8')
print('Created four DOCX files; source physical lines:',count)
