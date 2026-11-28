import { NextResponse } from "next/server";
import { getServerUser } from "@/lib/supabase/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export async function GET(req: Request) {
  const user = await getServerUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const botId = (searchParams.get("botId") || "").trim();
  if (!botId) {
    return NextResponse.json({ error: "Missing botId" }, { status: 400 });
  }

  const supabase = await createSupabaseServerClient();

  // Cleanup expired messages on chat load (safe fallback alongside pg_cron)
  try {
    await supabase.rpc("delete_expired_bot_messages");
  } catch {
    // ignore if function not yet deployed
  }

  const nowIso = new Date().toISOString();
  const { data, error } = await supabase
    .from("bot_messages")
    .select("id, role, text, created_at")
    .eq("user_id", user.id)
    .eq("bot_id", botId)
    .gt("expires_at", nowIso)
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) {
    console.error("[API /api/chat/history GET] Error:", error.message);
    return NextResponse.json({ error: "Failed to load chat history" }, { status: 500 });
  }

  // Return oldest first
  const messages = (data || [])
    .reverse()
    .map((m) => ({
      role: m.role as "user" | "model",
      text: String(m.text),
      t: new Date(String(m.created_at)).getTime(),
    }));

  return NextResponse.json({ messages });
}

export async function DELETE(req: Request) {
  const user = await getServerUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const botId = (searchParams.get("botId") || "").trim();
  if (!botId) {
    return NextResponse.json({ error: "Missing botId" }, { status: 400 });
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase
    .from("bot_messages")
    .delete()
    .eq("user_id", user.id)
    .eq("bot_id", botId);

  if (error) {
    console.error("[API /api/chat/history DELETE] Error:", error.message);
    return NextResponse.json({ error: "Failed to clear chat" }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
