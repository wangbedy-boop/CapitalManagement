from PIL import Image,ImageDraw,ImageFont
from pathlib import Path
import html,math
out=Path('软著申请/产出成果');W,H=1800,1220;scale=2
im=Image.new('RGB',(W*scale,H*scale),'#FAFAF7');d=ImageDraw.Draw(im);svg=[]
C={'ink':'#38454A','line':'#7C898A','blue':'#D9E2E5','sage':'#DEE5DB','rose':'#E8DCD9','sand':'#EBE5D9','lav':'#E2DEE8','white':'#FCFCFA'}
def font(n,b=False):return ImageFont.truetype('C:/Windows/Fonts/msyhbd.ttc' if b else 'C:/Windows/Fonts/msyh.ttc',n*scale)
def rect(x,y,w,h,fill,stroke=None,r=8,dash=False):
 stroke=stroke or C['line'];d.rounded_rectangle(tuple(int(v*scale) for v in (x,y,x+w,y+h)),radius=r*scale,fill=fill,outline=stroke,width=2*scale)
 svg.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{fill}" stroke="{stroke}" stroke-width="2"'+(' stroke-dasharray="7 6"' if dash else '')+'/>')
def txt(x,y,s,n=23,b=False,color=None):
 color=color or C['ink'];lines=s.split('\n');gap=n*1.5
 for j,line in enumerate(lines):
  yy=y+(j-(len(lines)-1)/2)*gap;d.text((int(x*scale),int(yy*scale)),line,font=font(n,b),fill=color,anchor='mm')
  svg.append(f'<text x="{x}" y="{yy}" text-anchor="middle" dominant-baseline="central" font-family="Microsoft YaHei, sans-serif" font-size="{n}" font-weight="{700 if b else 400}" fill="{color}">{html.escape(line)}</text>')
def line(points,arrow=True):
 pts=[(int(x*scale),int(y*scale)) for x,y in points];d.line(pts,fill=C['line'],width=3*scale)
 svg.append('<polyline points="'+' '.join(f'{x},{y}' for x,y in points)+'" fill="none" stroke="'+C['line']+'" stroke-width="3"'+(' marker-end="url(#arrow)"' if arrow else '')+'/>')
 if arrow:
  a,b=points[-2:];dx=b[0]-a[0];dy=b[1]-a[1];ll=max(1,math.hypot(dx,dy));ux=dx/ll;uy=dy/ll
  d.polygon([(b[0]*scale,b[1]*scale),((b[0]-12*ux+6*uy)*scale,(b[1]-12*uy-6*ux)*scale),((b[0]-12*ux-6*uy)*scale,(b[1]-12*uy+6*ux)*scale)],fill=C['line'])
def box(x,y,w,h,t,fill=C['white'],n=23,b=False):rect(x,y,w,h,fill);txt(x+w/2,y+h/2,t,n,b)
txt(900,58,'智慧财管系统 V1.0 物理架构图',36,True)
txt(900,105,'浏览器访问 · Node.js 本地服务 · SQLite 与文件存储',22,color='#7C898A')
# Layout follows the supplied layered reference, with a right-side external-service rail.
for y,h,label,color in [(155,160,'访问端',C['blue']),(360,300,'应用服务',C['lav']),(710,175,'公共支撑',C['sage']),(935,190,'数据存储',C['sand'])]:
 rect(50,y,135,h,color);txt(117.5,y+h/2,label,26,True);rect(210,y,1320,h,color)
# Browser layer
for x,title,body in [(245,'财务人员','会计 / 出纳 / 财务负责人'),(665,'业务人员','销售 / 采购 / 仓管'),(1085,'系统管理员','用户权限 / 备份管理')]:
 box(x,185,385,100,title+'\n'+body,n=23)
line([(870,315),(870,360)]);rect(902,320,230,32,'#FAFAF7','#FAFAF7',0);txt(1017,336,'HTTP 请求 / 响应',20)
# Single actual node service; no invented clusters or middleware.
txt(870,391,'Node.js 服务端（本机或局域网部署）',25,True)
rect(240,422,560,209,'#F6F4F8',dash=True);txt(520,449,'接入与请求处理',22,True)
box(265,475,245,58,'静态资源服务',C['blue']);box(530,475,245,58,'认证与会话',C['blue'])
box(265,549,245,58,'HTTP 路由',C['blue']);box(530,549,245,58,'账套与权限校验',C['blue'])
rect(830,422,670,209,'#F6F4F8',dash=True);txt(1165,449,'业务处理模块',22,True)
for x,t in [(855,'财务核算'),(1065,'销售 / 采购'),(1275,'仓库管理')]:box(x,475,195,58,t,C['rose'],22)
box(855,549,300,58,'系统与备份管理',C['rose']);box(1175,549,300,58,'智能助手',C['rose'])
line([(800,520),(830,520)])
# External rail
rect(1570,155,180,505,C['rose']);txt(1660,192,'外部服务',25,True)
box(1590,239,140,150,'模型服务\n\n对话推理',C['white'],23,True)
txt(1660,449,'服务端调用\n可配置接口\n\n需网络连接',21)
line([(1475,578),(1548,578),(1548,349),(1590,349)])
txt(1660,610,'智能助手使用',18)
line([(870,660),(870,710)])
# Services
for x,title,body in [(245,'余额与发生额','科目汇总 / 报表计算'),(560,'库存处理','库存检查 / 流水更新'),(875,'期间控制','锁定检查 / 结账约束'),(1190,'数据导出','报表及业务数据导出')]:
 box(x,745,305,105,title+'\n'+body,n=21)
line([(870,885),(870,935)])
# Storage
for x,title,body in [(245,'SQLite 数据库','app/data/finance.sqlite'),(665,'附件文件','app/data/attachments/'),(1085,'备份文件','app/data/backups/')]:
 box(x,968,385,120,title+'\n'+body,n=22)
txt(900,1172,'部署说明：各业务模块运行于同一 Node.js 应用，核心数据保存在本地 data 目录。',22,color='#697777')
prefix=out/'智慧财管系统V1.0-物理架构图-莫兰迪';im.save(str(prefix)+'.png',dpi=(300,300))
head=f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}"><defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L8,3 L0,6 Z" fill="{C["line"]}"/></marker></defs><rect width="100%" height="100%" fill="#FAFAF7"/>'
Path(str(prefix)+'.svg').write_text(head+''.join(svg)+'</svg>',encoding='utf-8')
preview=im.copy();preview.thumbnail((1800,1220));preview.save('软著申请/工作记录/物理架构图预览.png')
print('PNG and SVG created')
