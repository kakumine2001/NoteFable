import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { createUnifiedProject } from "@/lib/chat-project-api";
import { noteApiError } from "@/lib/note-api";
import { MAX_NOTE_GROUPS, readSmallJson, validGroupName } from "@/lib/note-groups";
import { prisma } from "@/lib/prisma";
import { fmt } from "@/lib/i18n/translate";

// 旧ワークスペースのグループ作成互換エンドポイント。実体は統一プロジェクト（ChatProject）を末尾に作る。
export async function POST(request: Request) {
  try {
    const name = validGroupName((await readSmallJson(request)).name);
    const user = await getOrCreateUser();
    const project = await createUnifiedProject(
      prisma,
      user.id,
      { name },
      fmt("You can have at most {max} groups.", { max: MAX_NOTE_GROUPS }),
    );
    return NextResponse.json(
      { group: { id: project.id, name: project.name, position: project.position ?? 0 } },
      { status: 201 },
    );
  } catch (error) { return noteApiError(error); }
}
