#!/usr/bin/env node
// Collect independent pregame projections for Rick's Picks.
// Requires Node 20+; no third-party packages.
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');

function fetchText(url) {
  return new Promise((resolve,reject)=>execFile('curl',['--compressed','--fail','--silent','--show-error','--location','--retry','2','--max-time','35',url],
    {encoding:'utf8',maxBuffer:12_000_000},(err,stdout)=>err?reject(err):resolve(stdout)));
}
function centralDay(date=new Date()) {
  return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
}
function xmlTags(text,tag) {
  const re=new RegExp('<'+tag+'\\s+([^>]+?)/?>','g');
  return [...text.matchAll(re)].map(m=>{
    const attrs={};
    for(const x of m[1].matchAll(/([a-z][a-z0-9]*)="([^"]*)"/gi))
      attrs[x[1]]=x[2].replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&apos;/g,"'");
    return {...attrs,getAttribute(k){return attrs[k]??null;}};
  });
}
function haslamScores(html,xml,day) {
  const data={mr:xmlTags(xml,'mr'),av:xmlTags(xml,'av'),ha:xmlTags(xml,'ha'),tg:xmlTags(xml,'tg')};
  if(data.mr.length<300||data.av.length!==1||data.ha.length!==1)throw new Error('Incomplete Haslametrics ratings XML');
  const start=html.indexOf('function refreshThisUpcomingGame(');
  const end=html.indexOf('function calcGameRating(',start);
  if(start<0||end<start)throw new Error('Haslametrics projection function not found');
  const wrapper=html.slice(start,end).trim();
  const splitFormula=wrapper.includes('calculateUpcomingGame(');
  let body;
  if(splitFormula){
    const formulaStart=html.indexOf('function calculateUpcomingGame(');
    if(formulaStart<0)throw new Error('Haslametrics calculation function missing');
    const after=html.slice(formulaStart+1);
    const boundary=after.search(/\n[ \t]*function\s+[A-Za-z_$][\w$]*\s*\(/);
    if(boundary<0)throw new Error('Cannot locate Haslametrics calculation boundary');
    body=html.slice(formulaStart,formulaStart+1+boundary).trim();
    if(!/\breturn\b/.test(body)||!/\bts\b/.test(body)||!/\bos\b/.test(body)||!body.endsWith('}'))throw new Error('Unexpected Haslametrics calculation structure');
    console.log('Haslametrics: using separated calculation function');
  }else{
    if(!/\b(?:var|let|const)\s+av_u\s*=/.test(wrapper)||!/\b(?:var|let|const)\s+ScoreDiff\s*=/.test(wrapper))throw new Error('Haslametrics formula structure changed');
    body=wrapper.replace(/}\s*$/,'return {ts,os};\n}');
  }
  const xmlDoc={getElementsByTagName:k=>data[k]||[]};
  const dom=new Map();
  const document={getElementById:k=>{if(!dom.has(k))dom.set(k,{innerHTML:'',style:{}});return dom.get(k);}};
  const context={xmlDoc,xmlhttp:{responseXML:xmlDoc},document,calcGameRating:()=>2,
    transId:x=>x,YearParam:'',ThisTimeIndependent:'',TimeIndependentParam:'',ThisYearShort:''};
  vm.createContext(context,{codeGeneration:{strings:false,wasm:false}});
  vm.runInContext(body,context,{timeout:1000});
  const wanted=`${Number(day.slice(5,7))}/${Number(day.slice(8,10))}/${day.slice(0,4)}`;
  const rows=[];
  for(const g of data.tg.filter(g=>g.d===wanted)) {
    const awayId=data.mr.findIndex(m=>m.t===g.t),homeId=data.mr.findIndex(m=>m.t===g.o);
    if(awayId<0||homeId<0){console.warn('Unresolved Haslametrics team:',g.t,g.o);continue;}
    const home=data.mr[homeId],away=data.mr[awayId];
    const avgAP=(Number(away.ap)+Number(home.ap))/2;
    const result=splitFormula
      ? context.calculateUpcomingGame(homeId,awayId,g.s==='A'?1:0,Number(g.pc),Number(g.sht),avgAP)
      : context.refreshThisUpcomingGame(g.o,homeId,g.t,awayId,1,g.s==='A'?1:0,Number(g.pc),Number(g.sht),avgAP,'Winner');
    if(!Number.isFinite(result?.ts)||!Number.isFinite(result?.os)){console.warn('Invalid Haslametrics scores:',g.t,g.o);continue;}
    rows.push({date:day,away:g.t,home:g.o,neutral:g.s!=='A',away_score:+result.os.toFixed(2),home_score:+result.ts.toFixed(2),
      home_margin:+(result.ts-result.os).toFixed(2)});
  }
  if(rows.length===0)throw new Error('Too few Haslametrics games for '+day);
  if(rows.some(r=>r.home_score<30||r.home_score>160||r.away_score<30||r.away_score>160))throw new Error('Implausible Haslametrics scores; refusing to publish');
  console.log('Haslametrics:',rows.length,'games; sample:',JSON.stringify(rows.slice(0,3)));
  return rows;
}
function parseTorvikCsv(text) {
  const rows=[];let row=[],field='',quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){
      if(c==='"'&&text[i+1]==='"'){field+='"';i++;}
      else if(c==='"')quoted=false;
      else field+=c;
    }else if(c==='"'&&field==='')quoted=true;
    else if(c===','){row.push(field);field='';}
    else if(c==='\n'){row.push(field.replace(/\r$/,''));if(row.length>1)rows.push(row);row=[];field='';}
    else field+=c;
  }
  if(quoted)throw new Error('Malformed Torvik CSV: unclosed quote');
  if(row.length||field){row.push(field.replace(/\r$/,''));rows.push(row);}
  if(!rows.some(r=>r.length>=15&&/^\d{1,2}\/\d{1,2}\/\d{2}$/.test(r[1])))throw new Error('Unexpected Torvik CSV schema');
  return rows;
}
function torvikScores(raw,day) {
  const [year,mon,date]=day.split('-');const wanted=`${Number(mon)}/${Number(date)}/${year.slice(2)}`;
  const rows=[];
  for(const g of raw) {
    if(g[1]!==wanted)continue;
    const pred=String(g[4]||'');
    const match=pred.match(/^(.*?)\s+(-?\d+(?:\.\d+)?),\s*(\d+)-(\d+)\s*\((\d+)%\)/);
    if(!match)continue; // non-D1 games may not have a numerical forecast
    const away=g[8],home=g[14],favorite=match[1];
    const margin=Math.abs(Number(match[2]));
    const favKey=s=>String(s).toLowerCase().replace(/[^a-z0-9]/g,'');
    const homeFavorite=favKey(home)===favKey(favorite);
    const awayFavorite=favKey(away)===favKey(favorite);
    if(!homeFavorite&&!awayFavorite)continue;
    rows.push({date:day,away,home,neutral:Number(g[7])===1,projected_favorite:favorite,
      home_margin:+(homeFavorite?margin:-margin).toFixed(2),win_probability:Number(match[5])/100});
  }
  if(rows.length===0)throw new Error('Too few Torvik games for '+day);
  return rows;
}
async function main(){
  const haslamOnly=process.argv.includes('--haslam-only');
  const day=process.argv.slice(2).find(arg=>arg!=='--haslam-only')||centralDay();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw new Error('Expected YYYY-MM-DD date');
  const season=Number(day.slice(0,4))+(Number(day.slice(5,7))>=7?1:0);
  const timedFetch=url=>fetchText(url).then(body=>({body,retrieved_at_utc:new Date().toISOString()}));
  const filename=path.join('wrong-team-projections',day,'projections.json');
  const previous=fs.existsSync(filename)?JSON.parse(fs.readFileSync(filename,'utf8')):{};
  async function retry(fn){
    let error;
    for(let i=0;i<3;i++){
      try{return await fn();}catch(e){error=e;if(i<2)await new Promise(r=>setTimeout(r,2000*(i+1)));}
    }
    throw error;
  }
  const results=await Promise.allSettled([
    haslamOnly?Promise.resolve(null):retry(async()=>{
      const errors=[];
      for(const format of ['json','csv']){
        try{
          const r=await timedFetch(`https://barttorvik.com/${season}_super_sked.${format}`);
          const rows=torvikScores(format==='json'?JSON.parse(r.body):parseTorvikCsv(r.body),day);
          console.log('Torvik source:',format,rows.length,'games');
          return {rows,time:r.retrieved_at_utc};
        }catch(e){errors.push(format+': '+e.message);}
      }
      throw new Error(errors.join(' | '));
    }),
    retry(async()=>{const [h,x]=await Promise.all([timedFetch('https://haslametrics.com/ratings.php'),timedFetch('https://haslametrics.com/ratings.xml')]);return {rows:haslamScores(h.body,x.body,day),time:x.retrieved_at_utc};})
  ]);
  const generated=new Date();
  const output={...previous,date:day,generated_at_utc:generated.toISOString()};
  for(const [i,key] of ['torvik','haslam'].entries()){
    if(haslamOnly&&key==='torvik')continue;
    const result=results[i], timeKey=key+'_retrieved_at_utc';
    if(result.status==='fulfilled'){
      output[key]=result.value.rows;output[timeKey]=result.value.time;
      output[key+'_source']='automated';output[key+'_collection_status']='fresh';
    }else{
      console.warn('::warning::'+key+' collection failed: '+result.reason);
      output[key]=previous[key]||[];output[timeKey]=previous[timeKey]||null;
      output[key+'_source']=previous[key+'_source']||null;
      output[key+'_collection_status']=output[key].length?'retained':'unavailable';
    }
  }
  if(haslamOnly&&results[1].status==='rejected')throw new Error('Haslametrics-only collection failed; existing snapshot preserved');
  if(results.every(r=>r.status==='rejected'))throw new Error('Both projection sources failed; existing snapshot preserved');
  if(haslamOnly&&!Array.isArray(output.torvik)){output.torvik=[];output.torvik_retrieved_at_utc=null;output.torvik_source=null;output.torvik_collection_status='unavailable';}
  const {torvik,haslam}=output;
  fs.mkdirSync(path.dirname(filename),{recursive:true});
  const body=JSON.stringify(output,null,2)+'\n';
  fs.writeFileSync(filename,body);
  const stamped=path.join(path.dirname(filename),generated.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z')+'.json');
  fs.writeFileSync(stamped,body);
  console.log(`Saved ${filename} and ${stamped}: ${torvik.length} Torvik, ${haslam.length} Haslametrics games`);
}
main().catch(err=>{console.error(err);process.exitCode=1;});
