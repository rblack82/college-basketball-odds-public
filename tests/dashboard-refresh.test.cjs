const test=require("node:test"),assert=require("node:assert/strict"),vm=require("node:vm"),fs=require("node:fs");
const html=fs.readFileSync("index.html","utf8");
const script=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).find(s=>s.includes('const WORKER = "https://basketball-model-refresh'));
assert.ok(script);
function element(tag){
  return {tag,children:[],style:{},hidden:false,disabled:false,textContent:"",value:"",
    append(...items){this.children.push(...items)},appendChild(item){this.children.push(item)},
    replaceChildren(...items){this.children=items},setAttribute(){},addEventListener(name,fn){this[name==="close"?"closeEvent":name]=fn},focus(){this.focused=true},blur(){this.focused=false},showModal(){this.open=true},close(){this.open=false;this["closeEvent"]?.()}};
}
async function simulate({mode="all",torvik=true,partial=false}={}){
  const body=element("body"),splits=element("button"),date=element("input"),loads=[],calls=[];
  const started=Date.parse("2026-12-11T18:30:00Z");
  const files=["collect-odds.yml","collect-dk-splits.yml","test-greg-sheet.yml","collect-wrong-team-projections.yml"];
  const selected=mode==="all"?files:[files[1]];
  const context={document:{body,createElement:element,getElementById:id=>id==="date"?date:splits},
    prompt:()=>"test-pin",alert:()=>{throw Error("Unexpected alert")},AbortSignal,
    centralDate:()=>"2026-12-11",setTimeout:fn=>queueMicrotask(fn),
    list:async path=>path.startsWith("snapshots")?[{name:"20261211T183100Z.json",path:"odds"}]:path.startsWith("dk-splits")?[{name:"splits-123100.json",path:"splits"}]:path.startsWith("greg-lines")?[{name:"lines.csv",path:"greg"}]:[{name:"projections.json",path:"projections"}],
    raw:async path=>JSON.stringify(path==="splits"?{collected_at_central:"2026-12-11T12:31:00-06:00"}:{date:"2026-12-11",torvik:[{}],haslam:[{}],torvik_source:torvik?"automated":"manual",torvik_retrieved_at_utc:torvik?"2026-12-11T18:31:00Z":"2026-12-11T17:00:00Z",haslam_retrieved_at_utc:"2026-12-11T18:31:00Z"}),
    load:async fresh=>{loads.push(fresh);return true},
    fetch:async(url,opts)=>{
      calls.push({url,body:JSON.parse(opts.body)});
      const failed=partial?files[0]:null;
      const status=url.endsWith("/refresh-status");
      const results=selected.filter(f=>!status||f!==failed).map(f=>status?{collector:f,state:"success"}:{collector:f,accepted:f!==failed});
      return {ok:status||!partial,json:async()=>status?{results}:{tracking:"test-token",date:"2026-12-11",started,results}};
    }};
  vm.runInNewContext(script,context);
  const [full,panel,dialog]=body.children;
  const form=dialog.children[0],pin=form.children[1];
  if(mode==="all"){
    full.onclick();assert.equal(dialog.open,true);assert.equal(pin.type,"password");assert.equal(pin.inputMode,"numeric");assert.equal(pin.focused,true);
    pin.value="0123";form.children[2].children[0].onclick();assert.equal(dialog.open,false);assert.equal(pin.value,"");assert.equal(calls.length,0);
    full.onclick();pin.value="0123";form.submit({preventDefault(){}});assert.equal(pin.value,"");assert.equal(dialog.open,false);
  }else splits.click();
  for(let i=0;i<30&&full.disabled;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(full.disabled,false,"refresh must finish");
  assert.equal(splits.disabled,false);
  assert.deepEqual(loads,[true],"report must automatically reload once");
  assert.equal(date.value,"2026-12-11");
  assert.equal(calls.filter(c=>!c.url.endsWith("/refresh-status")).length,1,"only one dispatch");
  assert.equal(calls[0].url.endsWith(mode==="all"?"/refresh":"/refresh-splits"),true);
  assert.equal(Object.hasOwn(calls[0].body,"pin"),mode==="all");
  if(mode==="all")assert.equal(calls[0].body.pin,"0123","leading zero must be preserved");
  assert.equal(calls.filter(c=>c.url.endsWith("/refresh-status")).length,1);
  return panel;
}
test("full model success reloads report once",async()=>{
  const panel=await simulate();
  assert.match(panel.children[0].textContent,/Model Updated Successfully/);
});
test("retained manual Torvik does not block automatic reload or claim all sources updated",async()=>{
  const panel=await simulate({torvik:false});
  assert.match(panel.children[0].textContent,/review source status/);
  const labels=panel.children[3].children.map(row=>row.children[1].textContent);
  assert.ok(labels.some(s=>s.includes("Manual data available")));
});
test("partial dispatch still refreshes report and reports failed collector",async()=>{
  const panel=await simulate({partial:true});
  assert.match(panel.children[0].textContent,/review source status/);
  assert.ok(panel.children[3].children.some(row=>row.children[1].textContent.includes("job failed")));
});
test("splits refresh needs no PIN and does not dispatch full model",async()=>{
  const panel=await simulate({mode:"splits"});
  assert.match(panel.children[0].textContent,/Model Updated Successfully/);
  assert.equal(panel.children[3].children.length,1);
});

test("December 22 team aliases resolve D1 roster, Greg and DK splits",()=>{
  const start=html.indexOf("const alias=");
  const end=html.indexOf("function neutralSiteLabel(",start);
  assert.ok(start>=0&&end>start,"dashboard matching functions found");
  const ctx=vm.createContext({});
  vm.runInContext(html.slice(start,end),ctx);
  const {teamKey,divisionOneKey,events,gregMap,findSplit}=vm.runInContext(
    "({teamKey,divisionOneKey,events,gregMap,findSplit})",ctx);
  const team=(name,home)=>({name,is_home:home,is_away:!home});
  const event=(away,home)=>({teams:[team(away,false),team(home,true)]});
  const d1=event("St. Thomas - Minnesota","Stanford");
  const nonD1=event("Kean","Saint Peter's");
  assert.equal(events({results:[{response:{events:[d1,nonD1]}}]}).length,1);
  assert.equal(divisionOneKey("St. Thomas (MN)"),divisionOneKey("St. Thomas - Minnesota"));
  const greg=gregMap("Rotation #,Team,Greg's Line\n606,Cent Florida,-14\n306512,Lousiana Tech,-15.5\n694,CS Northridge,-7.5");
  assert.equal(greg.get(teamKey("UCF")),-14);
  assert.equal(greg.get(teamKey("Louisiana Tech")),-15.5);
  assert.equal(greg.get(teamKey("CSU Northridge")),-7.5);
  const splits=[{away:"Mississippi Valley",home:"Ohio State",moneyline:null,spread:{bets_pct:0,handle_pct:0}}];
  assert.equal(findSplit(event("Mississippi Valley State","Ohio State"),splits),splits[0]);
});

test("Connecticut and UConn resolve Greg's line",()=>{
  const start=html.indexOf("const alias=");
  const end=html.indexOf("function neutralSiteLabel(",start);
  const ctx=vm.createContext({});
  vm.runInContext(html.slice(start,end),ctx);
  const {teamKey,gregMap}=vm.runInContext("({teamKey,gregMap})",ctx);
  assert.equal(teamKey("Connecticut"),teamKey("UConn"));
  const greg=gregMap("Rotation #,Team,Greg's Line\n704,Connecticut,-16.5");
  assert.equal(greg.get(teamKey("UConn")),-16.5);
});

test("stale daily projection alias recovers from newer immutable snapshot",async()=>{
  const start=html.indexOf("async function loadProjectionData(");
  const end=html.indexOf("let reportRequest=0;",start);
  assert.ok(start>=0&&end>start);
  const day="2026-12-23", old={date:day,generated_at_utc:day+"T11:16:20.588Z",torvik:[],haslam:[{}]},
    current={date:day,generated_at_utc:day+"T11:52:51.703Z",torvik:[{}],haslam:[{}]};
  let canonical=old;
  const paths=[];
  const ctx=vm.createContext({raw:async(path,fresh)=>{assert.equal(fresh,true);paths.push(path);return JSON.stringify(path==="projections.json"?canonical:current)}});
  vm.runInContext(html.slice(start,end),ctx);
  const loadProjectionData=vm.runInContext("loadProjectionData",ctx);
  const files=[{name:"projections.json",path:"projections.json"},{name:"20261223T115251Z.json",path:"snapshot"}];
  assert.equal((await loadProjectionData(files,day)).torvik.length,1);
  assert.deepEqual(paths,["projections.json","snapshot"]);
  paths.length=0;canonical=current;
  assert.equal((await loadProjectionData(files,day)).torvik.length,1);
  assert.deepEqual(paths,["projections.json"]);
  canonical={...current,generated_at_utc:day+"T12:00:00Z",torvik:[{},{}],torvik_source:"manual"};
  assert.equal((await loadProjectionData(files,day)).torvik.length,2);
});
