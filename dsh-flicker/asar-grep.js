const fs=require('fs'),path=require('path');
const base='/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai';
const pkgs=['dsh-client-ui-chat','dsh-client-ui-conversation','dsh-client-ui-session','dsh-client-ui-layout','dsh-client-ui-sidebar','dsh-client-ui-workspace','dsh-web-app'];
const words=/switchSession|selectSession|activateSession|openSession|flash|flicker|settling|data-phase/i;
function walk(d,out){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);
if(e.isDirectory()){if(e.name==='lib'||e.name==='node_modules'||e.name==='tests')continue;walk(p,out)}
else if(/\.(tsx?|css)$/.test(e.name)){const t=fs.readFileSync(p,'utf8');t.split('\n').forEach((l,i)=>{if(words.test(l))out.push(p.replace(base,'')+':'+(i+1)+': '+l.trim().slice(0,160))})}}}
const out=[];for(const p of pkgs){try{walk(path.join(base,p),out)}catch(e){out.push('ERR '+p+' '+e.message)}}
console.log(out.join('\n'));