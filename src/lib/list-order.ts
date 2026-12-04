import { msg } from "@/lib/i18n/translate";
export type ReorderRequest = { id: string; targetId: string; after: boolean };

// クライアント側のページ行で groupId と projectId が食い違わないよう、必ず 1 か所でそろえる。
export function pageProjectId(page: { groupId?: string | null; projectId?: string | null }): string | null {
  return page.projectId !== undefined ? page.projectId : (page.groupId ?? null);
}

export function withPageProject<T extends { groupId?: string | null; projectId?: string | null }>(
  page: T,
  projectId: string | null = pageProjectId(page),
): T & { groupId: string | null; projectId: string | null } {
  return { ...page, groupId: projectId, projectId };
}

export function reorderedIds(ids: string[], move: ReorderRequest) {
  if (!ids.includes(move.id) || !ids.includes(move.targetId)) throw new Error(msg("Item not found."));
  if (move.id===move.targetId) return ids;
  const result=ids.filter(id=>id!==move.id);
  result.splice(result.indexOf(move.targetId)+(move.after ? 1 : 0),0,move.id);
  return result;
}
export class OrderRefreshSync {
  private sequence=0;
  private edits=new Map<string,{position?:{value:number;sequence:number};group?:{value:string|null;sequence:number};parent?:{value:string|null;sequence:number}}>();
  mark(){return this.sequence;}
  saved(items:Array<{id:string;position?:number;groupId?:string|null;projectId?:string|null;parentId?:string|null}>){
    const sequence=++this.sequence;
    for(const item of items){
      const prev=this.edits.get(item.id);
      const hasProject=item.projectId!==undefined || item.groupId!==undefined;
      const nextProject=item.projectId!==undefined ? item.projectId : item.groupId;
      this.edits.set(item.id,{
        position:item.position!==undefined ? {value:item.position,sequence} : prev?.position,
        group:hasProject ? {value:nextProject ?? null,sequence} : prev?.group,
        parent:item.parentId!==undefined ? {value:item.parentId,sequence} : prev?.parent,
      });
    }
  }
  reconcile<T extends {id:string;position?:number;groupId:string|null;projectId?:string|null;parentId?:string|null}>(items:T[],started:number):T[]{
    return items.map(item=>{
      const base=withPageProject(item);
      const edit=this.edits.get(item.id);
      if(!edit) return base;
      const nextProject=edit.group && edit.group.sequence>started ? edit.group.value : base.projectId;
      return {
        ...base,
        ...(edit.position && edit.position.sequence>started ? {position:edit.position.value}:{}),
        groupId:nextProject,
        projectId:nextProject,
        ...(edit.parent && edit.parent.sequence>started ? {parentId:edit.parent.value}: {}),
      };
    });
  }
}
export function byPosition<T extends {position?:number;createdAt:string;id:string}>(a:T,b:T) {
  return (a.position ?? 0)-(b.position ?? 0) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}
