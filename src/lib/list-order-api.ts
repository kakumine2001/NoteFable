import { NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client";
import { getOrCreateUser } from "@/lib/auth";
import { databaseSchema, prisma } from "@/lib/prisma";
import { readSmallJson } from "@/lib/note-groups";
import { NoteValidationError } from "@/lib/note-document";
import { reorderedIds } from "@/lib/list-order";
import { descendantIds, setSubtreeGroup } from "@/lib/note-tree-server";
import { msg } from "@/lib/i18n/translate";

export async function reorderList(request: Request, kind: "chat" | "note") {
  try {
    const body=await readSmallJson(request);
    if(typeof body.id!=="string" || typeof body.targetId!=="string" || body.id.length>100 || body.targetId.length>100 || typeof body.after!=="boolean") throw new NoteValidationError(msg("Invalid move."));
    const user=await getOrCreateUser();
    const move={id:body.id,targetId:body.targetId,after:body.after};
    const items=await prisma.$transaction(async tx=>{
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${kind}-order:${user.id}`}))`;
      const rows=kind==="chat"
        ? await tx.session.findMany({where:{userId:user.id},orderBy:[{position:"asc"},{updatedAt:"desc"},{id:"desc"}],select:{id:true,position:true,projectId:true,pinned:true}})
        : await tx.notePage.findMany({where:{userId:user.id,deletedAt:null},orderBy:[{position:"asc"},{createdAt:"desc"},{id:"desc"}],select:{id:true,position:true,projectId:true,parentId:true}});
      const source=rows.find(row=>row.id===move.id), target=rows.find(row=>row.id===move.targetId);
      if(!source || !target) throw new NoteValidationError(msg("Item not found."),404);
      // ノート: 動かしたページは目印のページと同じ親の兄弟になる。自分の子孫（ゴミ箱経由も含む）の横へは動かせない（輪になる）。
      const allDescendants=kind==="note" ? await descendantIds(tx,user.id,source.id,{live:false}) : [];
      if(allDescendants.includes(target.id)) throw new NoteValidationError(msg("A page cannot be moved into its own sub-page."));
      const ids=reorderedIds(rows.map(row=>row.id),move);
      const table=Prisma.raw(`"${databaseSchema}"."${kind==="chat" ? "Session" : "NotePage"}"`);
      // Raw metadata-only writes avoid changing @updatedAt or note versions during autosave.
      await tx.$executeRaw(Prisma.sql`UPDATE ${table} AS t SET "position" = ordering.pos FROM unnest(${ids}::text[]) WITH ORDINALITY AS ordering(id,pos) WHERE t."id" = ordering.id AND t."userId" = ${user.id}`);
      if(kind==="chat" && "pinned" in target) {
        const targetProjectId=target.pinned && "projectId" in source ? source.projectId : target.projectId;
        await tx.$executeRaw(Prisma.sql`UPDATE ${table} SET "projectId" = ${targetProjectId}, "pinned" = ${target.pinned} WHERE "id" = ${source.id} AND "userId" = ${user.id}`);
        return ids.map((id,index)=>({id,position:index+1,...(id===source.id ? {projectId:targetProjectId,pinned:target.pinned} : {})}));
      }
      const note=target as {projectId:string|null;parentId:string|null};
      // 目印の親がゴミ箱に入っている（生きている一覧に無い）場合は、動かしたページを最上位（null）へ正規化する。
      const liveIds=new Set(rows.map(row=>row.id));
      const nextParentId=note.parentId && liveIds.has(note.parentId) ? note.parentId : null;
      await tx.$executeRaw(Prisma.sql`UPDATE ${table} SET "parentId" = ${nextParentId} WHERE "id" = ${source.id} AND "userId" = ${user.id}`);
      // 生きている子孫も目印と同じプロジェクトへそろえる。
      const movedSubtree=await setSubtreeGroup(tx,user.id,source.id,note.projectId);
      const liveChildren=new Set(movedSubtree.filter(id=>id!==source.id));
      return ids.map((id,index)=>({id,position:index+1,...(id===source.id ? {groupId:note.projectId,projectId:note.projectId,parentId:nextParentId} : liveChildren.has(id) ? {groupId:note.projectId,projectId:note.projectId} : {})}));
    });
    return NextResponse.json({items});
  } catch(error) {
    if(error instanceof NoteValidationError) return NextResponse.json({error:error.message},{status:error.status});
    console.error("Could not reorder list",error);
    return NextResponse.json({error:msg("Could not move the item. Please try again.")},{status:503});
  }
}
