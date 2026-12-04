import { describe, expect, it } from "vitest";
import { ChatProjectSync, detachSessionsFromProject, projectDetailKnowledge, projectKnowledgeCount, SessionOrganizationSync, sortProjects } from "./session-organization-sync";
const row={id:"s",title:"Old",pinned:false,projectId:null,createdAt:"",updatedAt:""};
describe("refreshing chat organization",()=>{
  it("retains edits confirmed while an old refresh was running",()=>{
    const sync=new SessionOrganizationSync();const mark=sync.mark();sync.saved("s",{title:"Renamed",pinned:true});
    expect(sync.reconcile([row],mark)[0]).toMatchObject({title:"Renamed",pinned:true});
  });
  it("accepts later remote values without permanently masking them",()=>{
    const sync=new SessionOrganizationSync();sync.saved("s",{title:"Renamed"});
    expect(sync.reconcile([{...row,title:"Remote"}],sync.mark())[0].title).toBe("Remote");
  });
  it("does not resurrect a conversation deleted during refresh",()=>{
    const sync=new SessionOrganizationSync();const mark=sync.mark();sync.removed("s");expect(sync.reconcile([row],mark)).toEqual([]);
  });
  it("applies only fields that changed after this refresh started",()=>{
    const sync=new SessionOrganizationSync();sync.saved("s",{title:"Earlier"});const mark=sync.mark();sync.saved("s",{pinned:true});
    expect(sync.reconcile([{...row,title:"Remote"}],mark)[0]).toMatchObject({title:"Remote",pinned:true});
  });
});
describe("refreshing projects",()=>{
  it("keeps the reference note count and instructions flag that the server returned",()=>{
    const sync=new ChatProjectSync();const mark=sync.mark();sync.saved({id:"a",name:"Mail",noteCount:2,hasInstructions:true});
    expect(sync.reconcile([{id:"a",name:"Mail",noteCount:0,hasInstructions:false}],mark)).toEqual([{id:"a",name:"Mail",noteCount:2,hasInstructions:true}]);
  });
  it("merges newly created projects while retaining existing ones",()=>{
    const sync=new ChatProjectSync();const mark=sync.mark();sync.saved({id:"new",name:"New"});
    expect(sync.reconcile([{id:"old",name:"Old"}],mark)).toEqual([{id:"old",name:"Old"},{id:"new",name:"New"}]);
  });
  it("does not undo renames or restore a deleted project",()=>{
    const sync=new ChatProjectSync();const mark=sync.mark();sync.saved({id:"a",name:"Renamed"});sync.removed("b");
    expect(sync.reconcile([{id:"a",name:"Old"},{id:"b",name:"Deleted"}],mark)).toEqual([{id:"a",name:"Renamed"}]);
  });
  it("detaches sessions from a deleted project and keeps them detached across stale refreshes",()=>{
    const orgSync=new SessionOrganizationSync();const mark=orgSync.mark();
    const initial=[{...row,id:"s1",projectId:"p1"},{...row,id:"s2",projectId:"p2"}];
    const next=detachSessionsFromProject(initial,"p1",orgSync);
    expect(next.map(s=>[s.id,s.projectId])).toEqual([["s1",null],["s2","p2"]]);
    expect(orgSync.reconcile(initial,mark).map(s=>[s.id,s.projectId])).toEqual([["s1",null],["s2","p2"]]);
  });
  it("preserves confirmed project reorder and pinned boundary changes across stale refreshes",()=>{
    const sync=new ChatProjectSync();const mark=sync.mark();
    sync.reordered([{id:"b",position:1,pinned:true},{id:"a",position:2}]);
    const reconciled=sync.reconcile([{id:"a",name:"A",position:0,pinned:false},{id:"b",name:"B",position:1,pinned:false}],mark);
    expect(reconciled.map(p=>[p.id,p.pinned,p.position])).toEqual([["b",true,1],["a",false,2]]);
  });
  it("sorts pinned projects first then by manual position",()=>{
    const ordered=sortProjects([
      {id:"u2",position:2,pinned:false},
      {id:"p2",position:3,pinned:true},
      {id:"u1",position:1,pinned:false},
      {id:"p1",position:0,pinned:true},
    ]);
    expect(ordered.map(p=>p.id)).toEqual(["p1","p2","u1","u2"]);
  });
  it("deduplicates pages that are both in-project and explicitly linked",()=>{
    const detail={
      files:[{id:"f1",filename:"a.pdf",mimeType:"application/pdf",size:10,hasText:true,isImage:false,createdAt:""}],
      pages:[
        {id:"p1",title:"In Project",icon:null},
        {id:"p2",title:"In Project + Priority",icon:null},
      ],
      notes:[
        {id:"p2",title:"In Project + Priority",icon:null,inProject:true},
        {id:"ext1",title:"External",icon:null,inProject:false},
      ],
    };
    const grouped=projectDetailKnowledge(detail);
    expect(grouped.files.map(f=>f.id)).toEqual(["f1"]);
    expect(grouped.inProjectPages.map(p=>p.id)).toEqual(["p1","p2"]);
    expect(grouped.linkedPageIds.has("p2")).toBe(true);
    expect(grouped.externalLinkedPages.map(n=>n.id)).toEqual(["ext1"]);
    expect(grouped.knowledgeCount).toBe(4);
    expect(projectKnowledgeCount({fileCount:1,pageCount:2,noteCount:2,knowledgeCount:4})).toBe(4);
  });
});
