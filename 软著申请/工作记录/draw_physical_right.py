from PIL import Image,ImageDraw,ImageFont
from pathlib import Path
import html,math
out=Path('软著申请/产出成果');W,H=1900,1270;scale=2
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


txt(950,55,'智慧财管系统 V1.0 物理架构图',35,True)
rect(50,110,1450,175,C['sand'],dash=True)
txt(775,139,'客户端物理节点',25,True)
for x,t in [(85,'财务人员 PC 设备\n会计 / 出纳 / 财务负责人'),(550,'业务人员 PC 设备\n销售 / 采购 / 仓管'),(1015,'系统管理员 PC 设备\n用户权限 / 备份管理')]:
 box(x,172,445,82,t,C['white'],21)
rect(50,340,1450,875,C['lav'],dash=True)
txt(775,373,'本地 / 局域网应用服务器',25,True)
for cx in [307,772,1237]:line([(cx,254),(cx,310)],False)
line([(307,310),(1430,310)],False);line([(1430,310),(1430,420)])
box(85,420,1380,85,'HTTP 接入与路由分发  /  静态资源服务  /  认证与会话  /  账套权限校验',C['white'],23)
line([(775,505),(775,545)])
rect(85,545,1380,380,'#F5F3F6')
box(108,570,115,330,'计\n算\n层',C['lav'],27,True)
rect(250,570,1188,145,C['rose'],dash=True)
txt(844,598,'Node.js 业务处理',23,True)
for x,t in [(275,'财务核算'),(565,'销售 / 采购'),(855,'仓库管理'),(1145,'智能助手')]:box(x,630,268,60,t,C['white'],24)
rect(250,745,1188,155,C['sage'],dash=True)
txt(844,775,'公共服务与系统管理',23,True)
for x,t in [(275,'余额与报表'),(565,'库存与期间控制'),(855,'用户与权限'),(1145,'导出与备份')]:box(x,813,268,60,t,C['white'],22)
# Right-hand model service: two content labels, API identified on the connection.
rect(1560,545,290,380,C['blue'],dash=True)
box(1585,590,240,100,'模型服务',C['white'],28,True)
box(1585,745,240,100,'对话推理',C['white'],28,True)
line([(1279,630),(1279,525),(1705,525),(1705,590)])
rect(1506,454,340,57,'#FAFAF7','#FAFAF7',0)
txt(1676,482,'DeepSeek V4 Pro API',24,True)
line([(1585,795),(1525,795),(1525,730),(1279,730),(1279,690)])
line([(775,925),(775,980)])
rect(85,980,1380,200,C['sand'])
box(108,1000,115,160,'存\n储\n层',C['sand'],27,True)
for x,t in [(255,'SQLite 数据库'),(650,'附件文件'),(1045,'备份文件')]:box(x,1025,365,115,t,C['white'],27)
prefix=out/'智慧财管系统V1.0-物理架构图-莫兰迪-右侧助手版'
im.save(str(prefix)+'.png',dpi=(300,300))
head=f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}"><defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L8,3 L0,6 Z" fill="{C["line"]}"/></marker></defs><rect width="100%" height="100%" fill="#FAFAF7"/>'
Path(str(prefix)+'.svg').write_text(head+''.join(svg)+'</svg>',encoding='utf-8')
preview=im.copy();preview.thumbnail((1600,1180));preview.save('软著申请/工作记录/右侧助手预览.png')
