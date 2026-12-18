import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Presentation,PresentationFile } from '@oai/artifact-tool';
const dir=path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/,'$1'));
const root=process.cwd();
const presentation=Presentation.create({slideSize:{width:1800,height:1220}});
const slide=presentation.slides.add();slide.background.fill='#FAFAF7';
const els=JSON.parse(await fs.readFile(path.join(root,'软著申请/工作记录/ppt/elements.json'),'utf8'));
let i=0;
const invisible={style:'solid',fill:'none',width:0};
for(const e of els){
 const name=`element-${++i}`;
 if(e.tag==='rect'){
  if(e.width==='100%')continue;
  slide.shapes.add({name,geometry:'roundRect',position:{left:+e.x,top:+e.y,width:+e.width,height:+e.height},borderRadius:+e.rx||0,fill:e.fill,line:{style:'solid',fill:e.stroke||'none',width:+e['stroke-width']||0}});
 }else if(e.tag==='text'){
  const size=+e['font-size'];const tw=e.tw;
  const sh=slide.shapes.add({name:i===1?'Title':name,geometry:'textbox',position:{left:+e.x-tw/2,top:+e.y-size, width:tw,height:size*2},fill:'none',line:invisible});
  sh.text=e.text;sh.text.style={typeface:'Microsoft YaHei',fontSize:`${Math.round(size*.75*2)/2}pt`,bold:e['font-weight']==='700',color:e.fill,alignment:'center',verticalAlignment:'middle',insets:0,wrap:'none',autoFit:'none'};
 }else{
  const pts=e.points.split(' ').map(p=>p.split(',').map(Number));
  const xs=pts.map(p=>p[0]),ys=pts.map(p=>p[1]);const l=Math.min(...xs),t=Math.min(...ys),w=Math.max(1,Math.max(...xs)-l),h=Math.max(1,Math.max(...ys)-t);
  slide.shapes.add({name,geometry:'custom',position:{left:l,top:t,width:w,height:h},fill:'none',line:{style:'solid',fill:e.stroke,width:+e['stroke-width']},customPaths:[{width:w,height:h,commands:pts.map((p,j)=>({[j?'lineTo':'moveTo']:{x:p[0]-l,y:p[1]-t}}))}]});
  if(e['marker-end']){const b=pts.at(-1),a=pts.at(-2),dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy),u=dx/len,v=dy/len;
   const tri=[b,[b[0]-12*u+6*v,b[1]-12*v-6*u],[b[0]-12*u-6*v,b[1]-12*v+6*u]];const xx=Math.min(...tri.map(p=>p[0])),yy=Math.min(...tri.map(p=>p[1]));
   slide.shapes.add({name:name+'-arrow',geometry:'custom',position:{left:xx,top:yy,width:12,height:12},fill:e.stroke,line:invisible,customPaths:[{width:12,height:12,commands:[...tri.map((p,j)=>({[j?'lineTo':'moveTo']:{x:p[0]-xx,y:p[1]-yy}})),{close:{}}]}]});
  }
 }
}
slide.speakerNotes.text='依据用户本次上传的架构图转换，保留原图文字和布局。全部文字、方框和线条为原生可编辑对象。';
const candidate=path.join(root,'软著申请/工作记录/ppt/candidate.pptx');
await (await PresentationFile.exportPptx(presentation)).save(candidate);
const skill='C:/Users/LX/.codex/plugins/cache/openai-primary-runtime/presentations/26.1208.11412/skills/presentations';
const {finalizePresentation}=await import(pathToFileURL(path.join(skill,'container_tools/artifact_tool_utils.mjs')).href);
const finalPath=path.join(root,'软著申请/产出成果/智慧财管系统V1.0-物理架构图-可编辑.pptx');
await finalizePresentation({workspaceDir:root,candidatePath:candidate,finalPath,pythonExecutable:'C:/Program Files/WindowsApps/OpenAI.CodexPrimaryRuntime.v26-1208-852-0_26.1208.852.0_x64__3k8sg7r9htsxt/dependencies/python/python.exe',integrityValidatorPath:path.join(skill,'container_tools/inspect_presentation_package_integrity.py'),layoutValidatorPath:path.join(skill,'container_tools/inspect_presentation_layout_geometry.py'),layoutArgs:['--expected-slide-size-emu','17145000,11620500'],requestedSlideCount:1,fontPolicy:{basis:'design',families:['Microsoft YaHei']},verifyArtifactToolImport:true,receiptPath:path.join(root,'软著申请/工作记录/ppt/validation.json')});
console.log(finalPath);
