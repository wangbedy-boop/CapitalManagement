from zipfile import ZipFile,ZIP_DEFLATED
from lxml import etree as E
from pathlib import Path
p=Path('软著申请/产出成果/设计说明书.docx');z=ZipFile(p);parts={n:z.read(n) for n in z.namelist()};z.close();ns={'w':'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
x=E.fromstring(parts['word/document.xml']);ps=x.findall('w:body/w:p',ns)
for p0 in ps:
 if p0.findall('.//w:instrText',ns):
  instr=''.join(t.text or '' for t in p0.findall('.//w:instrText',ns))
  if 'REF ' in instr:
   for t in p0.findall('.//w:instrText',ns)+p0.findall('.//w:fldChar',ns):t.getparent().remove(t)
for i in range(128,139):
 if not ''.join(ps[i].itertext()).strip():ps[i].getparent().remove(ps[i])
parts['word/document.xml']=E.tostring(x,xml_declaration=True,encoding='UTF-8',standalone=True)
for n,b in list(parts.items()):
 if n.startswith('word/header') and n.endswith('.xml'):
  h=E.fromstring(b)
  for pp in h.findall('.//w:p',ns):
   ts=pp.findall('.//w:t',ns)
   if ts:
    original=''.join(t.text or '' for t in ts)
    ts[0].text='智慧财管系统 V1.0' if '系统' in original else ''
    for t in ts[1:]:t.text=''
  parts[n]=E.tostring(h,xml_declaration=True,encoding='UTF-8',standalone=True)
 if n=='docProps/core.xml':
  h=E.fromstring(b)
  for el in h:
   if E.QName(el).localname in ['creator','lastModifiedBy']:el.text=''
  parts[n]=E.tostring(h,xml_declaration=True,encoding='UTF-8',standalone=True)
with ZipFile('软著申请/产出成果/设计说明书.docx','w',ZIP_DEFLATED) as z:
 for n,b in parts.items():z.writestr(n,b)
