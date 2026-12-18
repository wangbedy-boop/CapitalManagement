from pathlib import Path
from zipfile import ZipFile
from PIL import Image,ImageDraw
import io
p=next(Path('软著申请/参考资料').rglob('设计说明书.docx')); out=Path('软著申请/工作记录/结构修订');out.mkdir(exist_ok=True)
z=ZipFile(p);imgs=[]
for name in z.namelist():
 if name.startswith('word/media/'):
  try:
   im=Image.open(io.BytesIO(z.read(name))).convert('RGB'); im.thumbnail((300,240));imgs.append((name,im))
  except:pass
sheet=Image.new('RGB',(1200,280*((len(imgs)+3)//4)),'white');dr=ImageDraw.Draw(sheet)
for i,(n,im) in enumerate(imgs):x=i%4*300;y=i//4*280;sheet.paste(im,(x,y+25));dr.text((x,y),n,fill='black')
sheet.save(out/'参考图览.png');print(len(imgs))
