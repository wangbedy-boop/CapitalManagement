import pypdfium2 as pdf
from pathlib import Path
from PIL import Image,ImageDraw
w=Path('软著申请/工作记录/结构修订');d=pdf.PdfDocument(w/'设计说明书.pdf');print('pages',len(d))
for b in range(0,len(d),12):
 sheet=Image.new('RGB',(1200,1320),'#cccccc');dr=ImageDraw.Draw(sheet)
 for j in range(min(12,len(d)-b)):
  p=d[b+j];im=p.render(scale=1.4).to_pil().convert('RGB');im.save(w/f'page-{b+j+1}.png');im.thumbnail((290,405));xx=j%4*300;yy=j//4*440;sheet.paste(im,(xx,yy+25));dr.text((xx+10,yy+5),str(b+j+1),fill='black')
 sheet.save(w/f'sheet-{b//12}.png')
for i in range(len(d)):
 text=d[i].get_textpage().get_text_range();print(i+1,len(text),text[:50].replace('\r\n',' '))
