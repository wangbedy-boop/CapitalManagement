from PIL import Image,ImageDraw,ImageFont
from pathlib import Path
import html,math
out=Path('软著申请/产出成果');W,H=1900,1400;scale=2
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

txt(1035,54,'智慧财管系统 V1.0 物理架构图',35,True)
# Top-level client physical boundary
rect(390,110,1450,175,C['sand'],dash=True)
txt(1115,139,'客户端物理节点',25,True)
for x,t in [(425,'财务人员 PC 设备\n会计 / 出纳 / 财务负责人'),(890,'业务人员 PC 设备\n销售 / 采购 / 仓管'),(1355,'系统管理员 PC 设备\n用户权限 / 备份管理')]:
 box(x,172,445,82,t,C['white'],21)
# Local deployment boundary and external provider boundary
rect(390,345,1450,960,C['lav'],dash=True)
txt(1115,377,'本地 / 局域网应用服务器 · 单一 Node.js 应用部署',25,True)
rect(45,530,290,435,C['blue'],dash=True)
txt(190,565,'外部模型服务',25,True)
box(72,610,236,145,'可配置模型接口\nDeepSeek 等\n对话与工具调用',C['white'],22)
txt(190,822,'由服务端发起调用\n密钥保存在服务端\n按需访问公网',21)
txt(190,924,'智能助手使用',19)
# Three clients converge on an HTTP endpoint
for cx in [647,1112,1577]:
 line([(cx,254),(cx,310)],False)
line([(647,310),(1750,310)],False)
line([(1750,310),(1750,418)])
txt(1332,330,'HTTP 请求 / 响应',20)
box(425,420,1380,85,'HTTP 接入与路由分发  ·  静态资源服务  ·  认证与会话  ·  账套权限校验',C['white'],24)
line([(1115,505),(1115,545)])
# Compute physical layer
rect(425,545,1380,420,'#F5F3F6')
box(448,570,115,170,'计\n算\n层',C['lav'],27,True)
rect(590,570,1188,170,C['rose'],dash=True)
txt(1184,598,'Node.js 业务处理',23,True)
for x,t in [(615,'财务核算'),(905,'销售 / 采购'),(1195,'仓库管理'),(1485,'智能助手')]:box(x,632,268,77,t,C['white'],24)
rect(590,767,1188,172,C['sage'],dash=True)
txt(1184,795,'公共服务与系统管理',23,True)
for x,t in [(615,'余额与报表'),(905,'库存与期间控制'),(1195,'用户与权限'),(1485,'导出与备份')]:box(x,828,268,77,t,C['white'],22)
# Model outbound path and response, separated outside the compute boundary
line([(1619,632),(1619,524),(350,524),(350,660),(308,660)])
rect(660,510,420,29,C['lav'],C['lav'],0);txt(870,524,'HTTPS API 调用（智能助手）',19)
line([(308,710),(370,710),(370,753),(1619,753),(1619,709)])
rect(660,739,420,28,C['lav'],C['lav'],0);txt(870,753,'JSON 响应 / 工具调用结果',19)
# Storage physical layer
line([(1115,965),(1115,1020)]);rect(1150,975,255,30,C['lav'],C['lav'],0);txt(1277,990,'本地数据库与文件读写',19)
rect(425,1020,1380,245,C['sand'])
box(448,1045,115,195,'存\n储\n层',C['sand'],27,True)
for x,t,b in [(595,'SQLite 数据库','finance.sqlite'),(990,'附件文件','attachments/'),(1385,'备份文件','backups/')]:
 box(x,1065,365,135,t+'\n'+b,C['white'],25)
txt(1180,1235,'本地 app/data 目录',21)
txt(1115,1344,'部署边界内为本机服务与存储；外部模型仅供智能助手使用。',22,color='#697777')
prefix=out/'智慧财管系统V1.0-物理架构图-莫兰迪-外部结构版'
im.save(str(prefix)+'.png',dpi=(300,300))
head=f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}"><defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L8,3 L0,6 Z" fill="{C["line"]}"/></marker></defs><rect width="100%" height="100%" fill="#FAFAF7"/>'
Path(str(prefix)+'.svg').write_text(head+''.join(svg)+'</svg>',encoding='utf-8')
preview=im.copy();preview.thumbnail((1600,1180));preview.save('软著申请/工作记录/外部结构预览.png')
print('Created PNG and SVG')

