(function(){
'use strict';
const status=document.getElementById('status');
const disconnectButton=document.getElementById('disconnect');
const params=new URLSearchParams(window.location.hash.replace(/^#/,''));
const ticket=params.get('ticket')||'';
let sessionToken='';
let stopped=false;
let activeFrame=null;
let activeCancel=null;

function setStatus(text,state){status.textContent=text;status.dataset.state=state||'connecting';}
function makeToken(){
 const bytes=new Uint8Array(16);window.crypto.getRandomValues(bytes);
 return Array.from(bytes,value=>value.toString(16).padStart(2,'0')).join('');
}
function runJob(job){
 return new Promise(resolve=>{
  const frame=document.createElement('iframe');
  const channel=new MessageChannel();
  const token=makeToken();
  let finished=false;
  const timeoutMs=Math.max(1000,Math.min(3600000,Number(job.timeoutMs)||60000));
  const timer=setTimeout(()=>finish('timeout','Истёк тайм-аут локального выполнения.'),timeoutMs+2000);
  function finish(resultStatus,output){
   if(finished)return;finished=true;clearTimeout(timer);
   try{channel.port1.close();}catch(_){}
   try{frame.remove();}catch(_){}
   activeFrame=null;
   activeCancel=null;
   resolve({status:resultStatus,output:String(output||'').slice(0,10000)});
  }
  activeFrame=frame;
  activeCancel=function(){finish('stopped','Локальное выполнение остановлено: разрешение отозвано или устройство отключено.');};
  frame.setAttribute('sandbox','allow-scripts');
  frame.setAttribute('aria-hidden','true');
  frame.setAttribute('tabindex','-1');
  frame.setAttribute('title','Изолированный исполнитель JavaScript');
  frame.referrerPolicy='no-referrer';
  frame.style.cssText='position:fixed;width:1px;height:1px;left:-10000px;top:0;border:0;opacity:0;pointer-events:none';
  channel.port1.onmessage=function(event){
   const data=event.data;
   if(!data||data.token!==token||typeof data.output!=='string')return;
   finish(data.status||'error',data.output);
  };
  channel.port1.onmessageerror=function(){finish('error','Не удалось получить результат изолированного выполнения.');};
  frame.addEventListener('load',function(){
   if(finished||stopped)return;
   try{
    frame.contentWindow.postMessage({type:'tg-nexus-local-run',token,code:String(job.code||''),timeoutMs},'*',[channel.port2]);
   }catch(_){finish('error','Не удалось передать задачу изолированному исполнителю.');}
  },{once:true});
  frame.addEventListener('error',function(){finish('error','Не удалось загрузить изолированный Worker.');},{once:true});
  frame.src='/sandbox-runtime.html';
  document.body.appendChild(frame);
 });
}
async function sendResult(job,result){
 await fetch('/api/sandbox-agent/result',{
  method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+sessionToken},
  body:JSON.stringify({jobId:job.id,status:result.status,output:result.output})
 });
}
async function heartbeatLoop(){
 while(!stopped){
  await new Promise(resolve=>setTimeout(resolve,5000));
  if(stopped)break;
  try{
   const response=await fetch('/api/sandbox-agent/status',{headers:{authorization:'Bearer '+sessionToken},cache:'no-store'});
   if(response.status===401){
    stopped=true;
    if(activeCancel)activeCancel();
    setStatus('Подключение отозвано. Текущая локальная задача остановлена.','error');
    return;
   }
   if(!response.ok)throw new Error('Не удалось проверить подключение.');
  }catch(error){
   if(stopped)break;
   setStatus('Проверка подключения: '+String(error&&error.message||'временная ошибка'), 'error');
  }
 }
}
async function pollLoop(){
 while(!stopped){
  try{
   const response=await fetch('/api/sandbox-agent/next',{headers:{authorization:'Bearer '+sessionToken},cache:'no-store'});
   if(response.status===401)throw new Error('Подключение истекло. Отключите устройство и подключите его заново из /settings.');
   if(!response.ok)throw new Error('Сервер временно недоступен ('+response.status+').');
   const payload=await response.json();
   if(payload.job&&typeof payload.job.code==='string'){
    setStatus('ИИ выполняет локальную задачу…','online');
    const result=await runJob(payload.job);
    await sendResult(payload.job,result);
    setStatus('Устройство подключено. Ожидание задачи ИИ…','online');
   }else{
    setStatus('Устройство подключено. Ожидание задачи ИИ…','online');
   }
  }catch(error){
   if(stopped)break;
   setStatus(String(error&&error.message||'Связь потеряна.'),'error');
   await new Promise(resolve=>setTimeout(resolve,2500));
  }
 }
}
async function connect(){
 if(!ticket||ticket.length>100){setStatus('Ссылка подключения недействительна. Вернитесь в Telegram и получите новую ссылку через /settings.','error');return;}
 try{
  const response=await fetch('/api/sandbox-agent/connect',{
   method:'POST',headers:{'content-type':'application/json'},
   body:JSON.stringify({ticket})
  });
  const payload=await response.json().catch(()=>({}));
  if(!response.ok||!payload.sessionToken)throw new Error(payload.error||'Не удалось подключить устройство.');
  sessionToken=payload.sessionToken;
  window.history.replaceState({},document.title,window.location.pathname);
  disconnectButton.disabled=false;
  setStatus('Устройство подключено. Ожидание задачи ИИ…','online');
  void heartbeatLoop();
  await pollLoop();
 }catch(error){setStatus(String(error&&error.message||'Не удалось подключиться.'),'error');}
}
async function disconnect(){
 stopped=true;
 if(activeCancel)activeCancel();
 else if(activeFrame){try{activeFrame.remove();}catch(_){}activeFrame=null;}
 try{
  if(sessionToken)await fetch('/api/sandbox-agent/disconnect',{method:'POST',headers:{authorization:'Bearer '+sessionToken}});
 }catch(_){}
 sessionToken='';
 disconnectButton.disabled=true;
 setStatus('Устройство отключено.','error');
}
disconnectButton.addEventListener('click',disconnect);
window.addEventListener('beforeunload',function(){
 stopped=true;
 if(activeCancel)activeCancel();
 if(sessionToken){
  try{fetch('/api/sandbox-agent/disconnect',{method:'POST',headers:{authorization:'Bearer '+sessionToken},keepalive:true});}catch(_){}
 }
});
connect();
})();