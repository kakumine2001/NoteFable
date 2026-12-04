import {describe,expect,it} from "vitest";
import {byPosition,OrderRefreshSync,reorderedIds} from "./list-order";
describe("manual ordering",()=>{
  it("moves up and down without losing or duplicating rows",()=>{
    expect(reorderedIds(["a","b","c"],{id:"c",targetId:"a",after:false})).toEqual(["c","a","b"]);
    expect(reorderedIds(["a","b","c"],{id:"a",targetId:"c",after:true})).toEqual(["b","c","a"]);
  });
  it("does not accept missing rows",()=>expect(()=>reorderedIds(["a"],{id:"foreign",targetId:"a",after:true})).toThrow());
  it("sorts by manual position even when a note was edited more recently",()=>{
    const rows=[{id:"b",position:2,createdAt:"2030"},{id:"a",position:1,createdAt:"2020"}];expect(rows.sort(byPosition).map(row=>row.id)).toEqual(["a","b"]);
  });
  it("retains a group move on both groupId and projectId even after another position-only move",()=>{
    const sync=new OrderRefreshSync(),mark=sync.mark();sync.saved([{id:"a",position:5,groupId:"new"}]);sync.saved([{id:"a",position:6}]);
    expect(sync.reconcile([{id:"a",position:1,groupId:null,projectId:null}],mark)[0]).toEqual({id:"a",position:6,groupId:"new",projectId:"new"});
  });
  it("retains a cross-project move on both groupId and projectId when a stale reload finishes after the move",()=>{
    const sync=new OrderRefreshSync(),reloadMark=sync.mark();
    // Cross-project reorder carrying groupId/projectId, followed by a project-only move without changing position.
    sync.saved([{id:"a",position:5,groupId:"proj-b",projectId:"proj-b"},{id:"b",groupId:"proj-c",parentId:null}]);
    const reconciled=sync.reconcile([
      {id:"a",position:1,groupId:"proj-a",projectId:"proj-a"},
      {id:"b",position:2,groupId:"proj-a",projectId:"proj-a",parentId:"old-parent"},
      {id:"c",position:3,groupId:"proj-a"},
    ],reloadMark);
    expect(reconciled).toEqual([
      {id:"a",position:5,groupId:"proj-b",projectId:"proj-b"},
      {id:"b",position:2,groupId:"proj-c",projectId:"proj-c",parentId:null},
      {id:"c",position:3,groupId:"proj-a",projectId:"proj-a"},
    ]);
  });
});
