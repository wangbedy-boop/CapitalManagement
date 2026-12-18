from PIL import Image,ImageDraw,ImageFont
from pathlib import Path
from zipfile import ZipFile,ZIP_DEFLATED
import math
w=Path('软著申请/工作记录/结构修订');font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',27);bold=ImageFont.truetype('C:/Windows/Fonts/msyhbd.ttc',34)
def make(kind):
 im=Image.new('RGB',(1300,1020),'white');d=ImageDraw.Draw(im)
 def box(rect,t,color='#edf3f8'):
  d.rounded_rectangle(rect,radius=12,fill=color,outline='#47647b',width=3);d.multiline_text(((rect[0]+rect[2])/2,(rect[1]+rect[3])/2),t,font=font,fill='#193047',anchor='mm',align='center',spacing=12)
 def arrow(a,b):
  d.line([a,b],fill='#536c80',width=3);dx=b[0]-a[0];dy=b[1]-a[1];l=max(1,math.hypot(dx,dy));u=dx/l;v=dy/l;d.polygon([b,(b[0]-15*u+7*v,b[1]-15*v-7*u),(b[0]-15*u-7*v,b[1]-15*v+7*u)],fill='#536c80')
 if kind==1:
  d.text((650,50),'系统物理结构',font=bold,fill='#193047',anchor='mm')
  box((100,115,590,230),'财务岗位浏览器\n会计 / 出纳 / 财务负责人');box((710,115,1200,230),'业务岗位浏览器\n销售 / 采购 / 仓管 / 管理员')
  arrow((345,230),(345,345));arrow((955,230),(955,345));d.text((650,282),'本机或局域网 HTTP',font=font,fill='#536c80',anchor='mm')
  box((100,345,1200,480),'Node.js 应用服务\n静态资源 / 认证 / 路由 / 业务模块')
  box((100,610,440,760),'本地 SQLite\nfinance.sqlite');box((490,610,810,760),'本地文件\n附件 / 备份');box((860,610,1200,760),'智能助手模块\n模型请求与工具执行')
  for cx in [270,650,1030]:arrow((cx,480),(cx,610))
  box((860,865,1200,975),'外部模型服务\n按配置通过网络调用','#fff4dc');arrow((1030,760),(1030,865))
  d.text((400,875),'账务数据与附件由本地服务管理',font=font,fill='#536c80',anchor='mm')
 else:
  d.text((650,50),'系统框架图',font=bold,fill='#193047',anchor='mm');box((380,110,920,205),'智慧财管系统 V1.0')
  cols=[(60,420,'财务核算','账套与基础资料\n凭证审核记账\n账簿与财务报表\n往来及银行对账\n期间处理'),(470,830,'业务与系统管理','销售与采购\n仓库与库存\n业务凭证追溯\n用户角色权限\n备份与恢复'),(880,1240,'智能助手','自然语言会话\n业务数据查询\n草稿辅助生成\n草稿修改与作废\n会话历史')]
  for a,b,t,body in cols:
   cx=(a+b)//2;d.line([(650,205),(650,250),(cx,250)],fill='#536c80',width=3);arrow((cx,250),(cx,300));box((a,300,b,390),t);box((a,415,b,690),body);arrow((cx,690),(cx,780))
  box((60,780,1240,870),'公共服务：HTTP路由 / 会话 / 账套权限 / 余额 / 库存 / 期间锁定');arrow((650,870),(650,915));box((60,915,1240,995),'统一存储：SQLite数据库 / 附件文件 / 备份文件')
 p=w/f'架构_{kind}.png';im.save(p);return p.read_bytes()
p=Path('软著申请/产出成果/设计说明书.docx');z=ZipFile(p);parts={n:z.read(n) for n in z.namelist()};z.close();parts['word/media/image1.png']=make(1);parts['word/media/image2.png']=make(2)
with ZipFile(p,'w',ZIP_DEFLATED) as z:
 for n,b in parts.items():z.writestr(n,b)
