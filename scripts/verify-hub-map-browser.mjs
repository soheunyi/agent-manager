// Same isolated normal-build origin as the message checks.
export async function verifyHubMap(server,cdp,waitFor,assert,setViewport,saveShot){
  const ws={id:"hub-travel",name:"Travel rehearsal",threadIds:[],mainId:null};
  const calls=[];
  const map={ws,revision:"old",links:[],findings:[],routes:[{node:"a",machine:"hub",pane:"codex-app:sender"}],
    ideas:[{id:"a",parentId:null,workstreamId:ws.id,name:"Data checks",status:"active",pending:null,description:"Review results"}]};
  await cdp.evalJs("__ui.escape()");
  await waitFor(()=>cdp.evalJs("!document.querySelector('.ov-sheet')"),"Closed message history");
  server.showHub({hubMailWorkstreams:[ws],hubCatalogRevision:"catalog"},(req,res,url)=>{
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
  });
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
  // A stopped worker of this computer's own project has no other place while a hub is mounted.
  await setViewport(cdp,1360,850);
  const agent={id:"w",key:"herdr:w",source:"herdr",kind:"codex",title:"Worker",status:"blocked",ideaId:"local",ideaLabel:null,
    parentKey:null,lastActivityAt:null,cwd:null,note:"",task:{text:"Check the export",at:1},
    herdr:{paneId:"w1:p1",workspaceId:"w1",tabId:"w1:t1",name:"w",focused:false,agentSession:"w"}};
  server.showHub({hubMailWorkstreams:[ws],hubCatalogRevision:"catalog",agents:[agent],
    workstreams:[{id:"local",name:"Laptop project",threadIds:[],mainId:null,coordinatorId:null}]},()=>false);
  const dock='[...document.querySelectorAll(".ov-dock li")].find(e=>e.checkVisibility()&&e.textContent.includes("Check the export"))';
  await waitFor(()=>cdp.evalJs(`${dock}?.textContent.includes("Laptop project")??false`),"Local stopped worker beside an open hub agent");
  assert(await cdp.evalJs(`[...${dock}.querySelectorAll("button")].some(b=>b.textContent==="Go to pane")`),"No way to the stopped worker");
  await cdp.evalJs(`__ui.click(".ov-rail button","All sessions")`);
  await waitFor(()=>cdp.evalJs(`document.querySelector(".ov-rail").innerHTML.includes("1 waiting for you.")`),"Waiting mark on another page");
  console.log("PASS mounted desktop map inspection, scoped finding, wide and narrow views");
}
