from pathlib import Path
from docx import Document
p=next(Path('软著申请/参考资料').rglob('软件登记信息表.docx'))
d=Document(p)
for ti,t in enumerate(d.tables):
 for ri,r in enumerate(t.rows):
  vals=[]
  for c in r.cells:
   if c.text not in vals:vals.append(c.text)
  print(ti,ri,repr(vals))
