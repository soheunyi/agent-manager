// Same isolated normal-build origin as the message checks.
export async function verifyHubMap(server,cdp,waitFor,assert,setViewport,saveShot){
  const ws={id:"hub-travel",name:"Travel rehearsal",threadIds:[],mainId:null};
  const calls=[];
  const map={ws,revision:"old",links:[],findings:[],routes:[{node:"a",machine:"hub",pane:"codex-app:sender"}],
    ideas:[{id:"a",parentId:null,workstreamId:ws.id,name:"Data checks",status:"active",pending:null,description:"Review results"}]};
  await cdp.evalJs("__ui.escape()");
  await waitFor(()=>cdp.evalJs("!document.querySelector('.ov-sheet')"),"Closed message history");
  const answer=(req,res,url)=>{
    if(!url.pathname.endsWith("/hub-map"))return false;
    let data="";
    req.on("data",c=>data+=c);
    req.on("end",()=>{
      const body=data?JSON.parse(data):null;
      calls.push({path:url.pathname,method:req.method,token:req.headers.authorization==="Bearer "+server.token,body});
      if(body){
        map.findings.push({text:body.edit.text,by:"user",node:"a",at:Date.now()});
        map.revision="new";
      }
      res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify(map));
    });
    return true;
  };
  server.showHub({hubMailWorkstreams:[ws],hubCatalogRevision:"catalog"},answer);
  const run=code=>cdp.evalJs(`(()=>{const find=s=>document.querySelector(".ov-page "+s);${code}})()`);
  await waitFor(()=>run('return document.querySelector(".ov-stream.is-open strong")?.textContent==="Travel rehearsal"'),"Mounted workspace");
  await waitFor(()=>run('return [...document.querySelectorAll(".ov-node-name")].some(e=>e.textContent==="Data checks")'),"Hub map");
  assert(await run('return !find(".ov-composer")'),"Local workspace actions visible");
  await cdp.evalJs(`__ui.click(".ov-node","Data checks")`);
  await waitFor(()=>cdp.evalJs(`__ui.all("[role=tab]","Details").length===1`),"Hub agent open");
  await cdp.evalJs(`__ui.click("[role=tab]","Details")`);
  await waitFor(()=>run('return find(".idea-panel")?.textContent.includes("codex-app:sender")'),"Mounted route");
  assert(await run('return !find(".ov-composer,.coord-open,.no-coord,.edge-activity-trigger")'),"Local action exposed on hub map");
  await run('const f=find("textarea[name=finding]");f.value="Saved on hub";f.form.requestSubmit()');
  await waitFor(()=>run('return find(".idea-panel")?.innerText.includes("Saved on hub")'),"Finding saved");
  assert(calls.length===2&&calls.every(c=>c.token&&c.path==="/api/workstreams/hub-travel/hub-map")&&
    calls[0].method==="GET"&&calls[1].method==="POST"&&calls[1].body.revision==="old"&&
    calls[1].body.edit.node==="a"&&calls[1].body.edit.op==="finding","Map action used the wrong authority");
  for(const width of [1360,380]){
    await setViewport(cdp,width,850);
    await run('find(".idea-panel").scrollIntoView({block:"center"})');
    assert(await run('return find(".idea-panel").scrollWidth<=find(".idea-panel").clientWidth+1'),"Hub inspector overflow");
    assert(await run('return !find("[role=alert]") && !document.querySelector("[role=dialog]") && document.documentElement.scrollWidth<=innerWidth+1'),"Map is obscured or clipped");
    await saveShot(cdp,"hub-map-"+width);
  }
  // Stopped workers of this computer's own project have no other place while a hub is mounted. One works for an agent that
  // the hub does not know, the other for one whose ID is by chance that of a hub agent.
  await setViewport(cdp,1360,850);
  const worker=(id,ideaId,text)=>({id,key:"herdr:"+id,source:"herdr",kind:"codex",title:"Worker",status:"blocked",ideaId,ideaLabel:null,
    parentKey:null,lastActivityAt:Date.now()-60_000,cwd:null,note:"",task:{text,at:1},
    herdr:{paneId:"w1:"+id,workspaceId:"w1",tabId:"w1:t1",name:id,focused:false,agentSession:id}});
  const localIdea=(id,name)=>({id,parentId:null,workstreamId:"local",name,status:"active",pending:null,description:""});
  const laptop={hubCatalogRevision:"catalog",agents:[worker("w","local-idea","Check the export"),worker("v","a","Rerun the split")],
    workstreams:[{id:"local",name:"Laptop project",threadIds:[],mainId:null,coordinatorId:null}],
    ideas:[localIdea("local-idea","Laptop agent"),localIdea("a","Laptop twin")]};
  server.showHub({...laptop,hubMailWorkstreams:[ws]},answer);
  const row=text=>`[...document.querySelectorAll(".ov-dock li")].find(e=>e.checkVisibility()&&e.textContent.includes(${JSON.stringify(text)}))`;
  const docked=async where=>{
    await waitFor(()=>cdp.evalJs(`${row("Check the export")}?.textContent.includes("Laptop project, Laptop agent")??false`),"Local stopped worker "+where);
    assert(await cdp.evalJs(`${row("Rerun the split")}?.textContent.includes("Laptop project, Laptop twin")??false`),"Second local stopped worker "+where);
    assert(await cdp.evalJs(`[...${row("Check the export")}.querySelectorAll("button")].map(b=>b.textContent).join()==="Go to pane"`),"A local worker offers more than its pane");
  };
  await docked("beside an open hub agent");
  // They are no part of the hub project: its record leaves them out, and its own rows still lead to its own agents.
  await cdp.evalJs(`__ui.click(".ov-talk button","Main")`);
  await waitFor(()=>run('return find(".ov-activity")?.textContent.includes("Saved on hub")'),"Record of the hub project");
  assert(await run('return !/Check the export|Rerun the split|Laptop/.test(find(".ov-activity").textContent)'),"Local worker in the record of a hub project");
  await docked("on Main");
  await run('[...find(".ov-activity").querySelectorAll("button")].find(b=>b.textContent.includes("Data checks")).click()');
  await waitFor(()=>run('return find(".ov-idea-head h1")?.textContent==="Data checks"'),"A row of the hub record opens its agent");
  await cdp.evalJs(`__ui.click(".ov-rail button","All sessions")`);
  await waitFor(()=>cdp.evalJs(`document.querySelector(".ov-rail").innerHTML.includes("2 waiting for you.")`),"Waiting mark on another page");
  await cdp.evalJs(`document.querySelector(".ov-rail-btn.is-workstreams").click()`);
  await waitFor(()=>run('return find(".ov-idea-head h1")?.textContent==="Data checks"'),"Back at the agent of the hub that was open");
  // A hub without a project still shows them, on a phone too.
  server.showHub({...laptop,hubMailWorkstreams:[]},()=>false);
  for(const width of [1360,380]){
    await setViewport(cdp,width,850);
    await waitFor(()=>cdp.evalJs('document.querySelector(".ov-first")!==null'),"Empty hub");
    await docked("on an empty hub");
    assert(await cdp.evalJs("document.documentElement.scrollWidth<=innerWidth+1"),"Empty hub overflow");
    await saveShot(cdp,"hub-empty-"+width);
  }
  console.log("PASS mounted desktop map inspection, scoped finding, wide and narrow views");
}
