import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readSmallJson } from "@/lib/note-groups";
import {
  listProjectSummaries,
  projectError,
  validProjectColor,
  validProjectDescription,
  validProjectIcon,
  validProjectName,
  validProjectPinned,
} from "@/lib/chat-project-api";
import { NoteValidationError } from "@/lib/note-document";
import { msg } from "@/lib/i18n/translate";

export async function GET() {
  try {
    const user = await getOrCreateUser();
    return NextResponse.json({ projects: await listProjectSummaries(prisma, user.id) });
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
    const project = await prisma.$transaction(async tx => {
      // Serialize creations for this owner so the limit also holds for concurrent requests.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${user.id}))`;
      if (await tx.chatProject.count({ where: { userId: user.id } }) >= 50) throw new NoteValidationError(msg("You can have at most 50 projects."));
      return tx.chatProject.create({
        data: {
          userId: user.id,
          name,
          ...(description !== undefined ? { description } : {}),
          ...(icon !== undefined ? { icon } : {}),
          ...(color !== undefined ? { color } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
        },
        select: { id: true, name: true, description: true, icon: true, color: true, pinned: true, updatedAt: true },
      });
    });
    const updatedAt = project.updatedAt instanceof Date ? project.updatedAt.toISOString() : undefined;
    // A new project has no instructions, reference pages or files yet; return the same shape as the list.
    return NextResponse.json({
      project: {
        id: project.id,
        name: project.name,
        description: project.description ?? null,
        icon: project.icon ?? null,
        color: project.color ?? null,
        pinned: Boolean(project.pinned),
        noteCount: 0,
        fileCount: 0,
        hasInstructions: false,
        ...(updatedAt ? { updatedAt } : {}),
      },
    }, { status: 201 });
  } catch (error) { return projectError(error); }
}
