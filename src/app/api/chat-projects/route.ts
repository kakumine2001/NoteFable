import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readSmallJson } from "@/lib/note-groups";
import {
  createUnifiedProject,
  listProjectSummaries,
  projectError,
  validProjectColor,
  validProjectDescription,
  validProjectIcon,
  validProjectName,
  validProjectPinned,
} from "@/lib/chat-project-api";
import { msg } from "@/lib/i18n/translate";

export async function GET() {
  try {
    const user = await getOrCreateUser();
    return NextResponse.json(
      { projects: await listProjectSummaries(prisma, user.id) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) { return projectError(error); }
}

export async function POST(request: Request) {
  try {
    const body = await readSmallJson(request);
    const name = validProjectName(body.name);
    const description = "description" in body ? validProjectDescription(body.description) : undefined;
    const icon = "icon" in body ? validProjectIcon(body.icon) : undefined;
    const color = "color" in body ? validProjectColor(body.color) : undefined;
    const pinned = "pinned" in body ? validProjectPinned(body.pinned) : undefined;
    const user = await getOrCreateUser();
    const project = await createUnifiedProject(
      prisma,
      user.id,
      { name, description, icon, color, pinned },
      msg("You can have at most 50 projects."),
    );
    return NextResponse.json({ project }, { status: 201 });
  } catch (error) { return projectError(error); }
}
