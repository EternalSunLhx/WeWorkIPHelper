import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const LOCK_PATH=/^node_modules\/(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:\/node_modules\/(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)*$/i;
const NOTICE=/^(?:(?:licen[cs]es?|notices?|copying|copyright|authors|legal)(?:[._-].*)?|third[-_. ]party[-_. ](?:licen[cs]es?|notices?|copyright)(?:[._-].*)?)$/i;
const EXCLUDED=new Set(['node_modules','.git','.cache','artifacts','browser-control','data','data-local','test-results']);
const MAX_FILE=16*1024*1024,MAX_TOTAL=256*1024*1024,MAX_ENTRIES=500000;
const slash=value=>value.split(sep).join('/');
function contained(root,path){const part=relative(root,path);return part!==''&&!isAbsolute(part)&&part!=='..'&&!part.startsWith('..'+sep)}
function regular(path,max){const info=lstatSync(path);if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>max)throw new Error('Expected a bounded regular metadata file');return info}
function optionalInfo(path){try{return lstatSync(path)}catch(error){if(error.code==='ENOENT')return null;throw error}}
function json(path,max){regular(path,max);return JSON.parse(readFileSync(path,'utf8'))}
function simple(value,max=512){return typeof value==='string'&&value.length>0&&value.length<=max&&!/[\x00-\x1f\x7f]/.test(value)}

// Resolve no symlinks, including intermediate package/output directories. This
// keeps a misleading package-lock or existing output tree inside the project.
function directory(root,parts,create=false){
 let current=root;
 for(const part of parts){
  if(!part||part==='.'||part==='..'||part.includes('/')||part.includes('\\'))throw new Error('Unsafe relative directory');
  current=join(current,part);if(!contained(root,current))throw new Error('Directory escaped its root');
  if(!optionalInfo(current)){if(!create)return null;mkdirSync(current,{mode:0o755})}
  const info=lstatSync(current);if(info.isSymbolicLink()||!info.isDirectory())return null;
 }
 return current;
}
function write(root,parts,bytes){
 const parent=directory(root,parts.slice(0,-1),true);if(!parent)throw new Error('Notice output contains a non-directory or symlink');
 const name=parts.at(-1);if(!name||name==='.'||name==='..'||name.includes('/')||name.includes('\\'))throw new Error('Unsafe output filename');
 const target=join(parent,name);if(!contained(root,target))throw new Error('Notice output escaped its root');
 if(optionalInfo(target))regular(target,MAX_FILE);
 writeFileSync(target,bytes,{mode:0o644});
}

/** Collect installed production packages and bundled notices without loading package code. */
export function collectNotices(projectRoot=ROOT){
 const root=realpathSync(resolve(projectRoot));
 const lock=json(join(root,'package-lock.json'),16*1024*1024);
 if(!lock||![2,3].includes(lock.lockfileVersion)||!lock.packages||typeof lock.packages!=='object'||Array.isArray(lock.packages))throw new Error('An npm package lock with package metadata is required');
 const entries=Object.entries(lock.packages).filter(([path])=>path!=='');
 // Validate the complete lock before creating output, even entries not installed.
 for(const [path,metadata] of entries){
  if(!LOCK_PATH.test(path)||path.split('/').some(part=>part==='.'||part==='..')||!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw new Error('Unexpected package-lock path or metadata');
 }
 const output=directory(root,['third-party-notices'],true);if(!output)throw new Error('Notice output must be a regular directory');
 const packages=[],skipped={developmentPackages:0,notInstalledPackages:0,symlinks:0};
 let visited=0,totalBytes=0;
 for(const [lockPath,metadata] of entries.sort(([a],[b])=>a<b?-1:a>b?1:0)){
  if(metadata.dev===true){skipped.developmentPackages++;continue}
  const packageRoot=directory(root,lockPath.split('/'));
  if(!packageRoot){skipped.notInstalledPackages++;continue}
  const metadataFile=join(packageRoot,'package.json');
  if(!existsSync(metadataFile)){skipped.notInstalledPackages++;continue}
  if(lstatSync(metadataFile).isSymbolicLink()){skipped.symlinks++;continue}
  const installed=json(metadataFile,1024*1024);
  if(!simple(installed.name)||!simple(installed.version))throw new Error('Installed package identity is missing');
  const declaredLicense=simple(installed.license,2048)?installed.license:simple(metadata.license,2048)?metadata.license:null;
  const files=[];
  function walk(folder,parts=[]){
   if(parts.length>64)throw new Error('Package tree is too deep');
   for(const name of readdirSync(folder).sort()){
    if(++visited>MAX_ENTRIES)throw new Error('Installed package tree is too large');
    const source=join(folder,name);if(!contained(packageRoot,source))throw new Error('Notice source escaped its package');
    const info=lstatSync(source);
    if(info.isSymbolicLink()){skipped.symlinks++;continue}
    if(info.isDirectory()){if(!EXCLUDED.has(name))walk(source,[...parts,name]);continue}
    if(!info.isFile()||info.nlink!==1||!NOTICE.test(name))continue;
    if(info.size>MAX_FILE||totalBytes+info.size>MAX_TOTAL)throw new Error('Third-party notice size limit exceeded');
    const bytes=readFileSync(source);totalBytes+=bytes.length;
    const outputParts=['packages',...lockPath.split('/'),...parts,name];
    write(output,outputParts,bytes);
    files.push({sourcePath:slash(relative(root,source)),path:outputParts.join('/'),sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length});
   }
  }
  walk(packageRoot);
  packages.push({name:installed.name,version:installed.version,declaredLicense,lockPath,noticeStatus:files.length?'copied':'not-found',files});
 }
 const manifest={schemaVersion:1,packages,skipped};
 const manifestBytes=Buffer.from(JSON.stringify(manifest,null,2)+'\n');
 if(manifestBytes.length>MAX_FILE)throw new Error('Third-party manifest size limit exceeded');
 write(output,['manifest.json'],manifestBytes);
 return manifest;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 if(process.argv.length!==2)throw new Error('Run the collector from its project without arguments');
 const manifest=collectNotices();
 console.log(JSON.stringify({ok:true,packages:manifest.packages.length,files:manifest.packages.reduce((sum,item)=>sum+item.files.length,0),withoutNoticeFiles:manifest.packages.filter(item=>item.noticeStatus==='not-found').length,output:'third-party-notices/manifest.json'}));
}
