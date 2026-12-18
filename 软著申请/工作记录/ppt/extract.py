from pathlib import Path
from lxml import etree as E
from PIL import ImageFont
import json
p=Path('软著申请/产出成果/智慧财管系统V1.0-物理架构图-莫兰迪.svg');r=E.parse(str(p)).getroot();data=[]
for el in r:
 tag=E.QName(el).localname
 if tag in ['rect','text','polyline']:
  item={'tag':tag,**dict(el.attrib),'text':el.text or ''}
  if tag=='text':
   n=float(el.get('font-size'));f=ImageFont.truetype('C:/Windows/Fonts/msyhbd.ttc' if el.get('font-weight')=='700' else 'C:/Windows/Fonts/msyh.ttc',int(n*4));item['tw']=f.getlength(el.text or '')/4+22
  data.append(item)
Path('软著申请/工作记录/ppt/elements.json').write_text(json.dumps(data,ensure_ascii=False),encoding='utf-8')
