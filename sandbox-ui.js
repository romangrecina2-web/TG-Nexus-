(function(){
'use strict';
const source=document.getElementById('source'),runButton=document.getElementById('run'),stopButton=document.getElementById('stop'),clearButton=document.getElementById('clear'),timeoutSelect=document.getElementById('timeout'),output=document.getElementById('output'),status=document.getElementById('status');
const MAX_CODE_LENGTH=50000,MAX_OUTPUT_LENGTH=10000;let activeRun=null;
function finish(run,result,state){
 if(!run||run.finished)return;run.finished=true;clearTimeout(run.timer);
 try{run.port.close();}catch(_){}try{run.frame.remove();}catch(_){}
 if(activeRun===run)activeRun=null;runButton.disabled=false;stopButton.disabled=true;
 output.textContent=String(result||'').slice(0,MAX_OUTPUT_LENGTH);status.textContent='Статус: '+state;
}
function token(){const b=new Uint8Array(16);if(window.crypto&&window.crypto.getRandomValues){window.crypto.getRandomValues(b);return Array.from(b,v=>v.toString(16).padStart(2,'0')).join('');}return Date.now().toString(36)+Math.random().toString(36).slice(2);}
function runCode(){
 if(activeRun)finish(activeRun,'Предыдущий запуск остановлен.','остановлено');
 const code=source.value;if(!code.trim()){status.textContent='Введите JavaScript-код.';return;}
 if(code.length>MAX_CODE_LENGTH){status.textContent='Лимит кода — 50 000 символов.';return;}
 if(typeof MessageChannel!=='function'){status.textContent='Этот браузер не поддерживает MessageChannel.';return;}
 const channel=new MessageChannel(),frame=document.createElement('iframe'),id=token(),seconds=Math.max(1,Math.min(60,Number(timeoutSelect.value)||15));
 const run={frame,port:channel.port1,finished:false,timer:null};
 frame.setAttribute('sandbox','allow-scripts');frame.setAttribute('allow','');frame.setAttribute('aria-hidden','true');frame.setAttribute('tabindex','-1');frame.setAttribute('title','Изолированное выполнение JavaScript');frame.referrerPolicy='strict-origin';
 frame.style.cssText='position:fixed;width:1px;height:1px;left:-10000px;top:0;border:0;opacity:0;pointer-events:none';
 channel.port1.onmessage=function(event){const data=event.data;if(!data||data.token!==id||typeof data.output!=='string')return;finish(run,data.output,data.status||'готово');};
 channel.port1.onmessageerror=function(){finish(run,'Не удалось прочитать результат выполнения.','ошибка');};
 frame.addEventListener('load',function(){if(run.finished||activeRun!==run)return;try{frame.contentWindow.postMessage({type:'tg-shell-sandbox-run',token:id,code},'*',[channel.port2]);}catch(_){finish(run,'Не удалось создать канал песочницы.','ошибка');}},{once:true});
 frame.addEventListener('error',function(){finish(run,'Не удалось загрузить изолированный исполнитель.','ошибка');},{once:true});
 activeRun=run;runButton.disabled=true;stopButton.disabled=false;output.textContent='';status.textContent='Выполняется локально в изолированном iframe…';
 run.timer=setTimeout(function(){finish(run,'Время выполнения вышло. Iframe уничтожен.','тайм-аут');},seconds*1000);
 frame.src='/sandbox-runtime.html';document.body.appendChild(frame);
}
runButton.addEventListener('click',runCode);stopButton.addEventListener('click',function(){if(activeRun)finish(activeRun,'Запуск остановлен пользователем.','остановлено');});
clearButton.addEventListener('click',function(){output.textContent='';status.textContent='Вывод очищен.';});
source.addEventListener('keydown',function(event){if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();runCode();}});
window.addEventListener('pagehide',function(){if(activeRun)finish(activeRun,'','страница закрыта');});
})();