// Only a normalized local copy may be previewed or included in an export.
// A link or a manually typed filesystem path remains a private note.
export const maxCharacterBytes=20*1024*1024;
export const maxCharacterSide=4096;
export function characterName(name) {
  const match=typeof name==='string' && /^character-([0-9a-f]{64})(?:-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?\.png$/u.exec(name);
  if(match)return {name,sha256:match[1]};
}
export function characterFile(value) {
  if(typeof value!=='string' || !value || value.length>2000 || /[\x00-\x1f\x7f]/u.test(value))return;
  const path=value.trim();
  if(!/^(?:[a-z]:[\\/]|\/(?!\/))/iu.test(path) || path.split(/[\\/]/u).includes('..'))return;
  const name=path.split(/[\\/]/u).at(-1);
  return characterName(name);
}
export function characterForShot(project,shot) {
  return characterFile(shot?.referenceImage?.trim() || project.characterReference);
}
export function characterLibrary(projects,account) {
  const seen=new Set(),list=[];
  function add(value,title,shot) {
    const file=characterFile(value);
    if(!file || seen.has(file.sha256) || list.length>=32)return;
    list.push({...file,path:value.trim(),title:shot?title+' · 镜头 '+shot:title});seen.add(file.sha256);
  }
  const sorted=[...projects].filter(p=>p && (!p.account || p.account===account)).sort((a,b)=>
    (Date.parse(b.updatedAt||b.createdAt)||0)-(Date.parse(a.updatedAt||a.createdAt)||0));
  for(const project of sorted) {
    add(project.characterReference,project.title);
    for (const [i,shot] of project.shots.entries()) add(shot.referenceImage,project.title,i+1);
    if(list.length===32)break;
  }
  return list;
}
