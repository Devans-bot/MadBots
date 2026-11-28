import { NextResponse } from "next/server";
import { runLLMPipeline, type FallbackEvent } from "@/lib/LLMpipline";
import { createSupabaseServerClient, getServerUser } from "@/lib/supabase/server";
import { checkAndIncrementUsage } from "@/lib/usage";

export const maxDuration = 60;

export type { FallbackEvent };

const MAX_MESSAGE_CHARS = 2000;

async function persistBotMessages(params: {
  userId: string | null | undefined;
  botId: string;
  userText: string;
  replyText: string;
  isError: boolean;
}) {
  const { userId, botId, userText, replyText, isError } = params;
  // Never store error messages in chat history
  if (!userId || !botId || !userText.trim() || !replyText.trim() || isError) return;
  if (/servers are busy|timed out|unable to reach|unable to respond|received empty response/i.test(replyText)) {
    return;
  }

  try {
    const supabase = await createSupabaseServerClient();
    const now = Date.now();
    await supabase.from("bot_messages").insert([
      {
        user_id: userId,
        bot_id: botId,
        role: "user",
        text: userText,
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
      },
      {
        user_id: userId,
        bot_id: botId,
        role: "model",
        text: replyText,
        created_at: new Date(now + 1).toISOString(),
        expires_at: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
      },
    ]);
  } catch (err) {
    console.error("[API /api/chat] Failed to persist bot_messages:", err);
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
    }

    const user = await getServerUser();
    const { botId, messages, level, customConfig } = body as Record<string, unknown>;

    if (Array.isArray(messages) && messages.length > 0) {
      const lastMsg = messages[messages.length - 1] as { text?: unknown } | undefined;
      if (typeof lastMsg?.text === "string" && lastMsg.text.length > MAX_MESSAGE_CHARS) {
        return NextResponse.json(
          { error: `Message is too long (max ${MAX_MESSAGE_CHARS} characters).` },
          { status: 400 }
        );
      }
    }

    const usage = await checkAndIncrementUsage(user?.id ?? null);
    if (!usage.allowed) {
      return NextResponse.json(
        { error: usage.message, reply: usage.message, limitReached: true },
        { status: 429 }
      );
    }

    const lastUserText =
      Array.isArray(messages) && messages.length > 0
        ? String((messages[messages.length - 1] as { text?: unknown })?.text || "")
        : "";

    const wantsStream =
      req.headers.get("accept")?.includes("application/x-ndjson") || Boolean(body.stream);

    if (wantsStream) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const sendLine = (obj: Record<string, unknown>) => {
            controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
          };
          try {
            const { status, body: resultBody } = await runLLMPipeline({
              botId,
              messages,
              level,
              customConfig: customConfig as Parameters<typeof runLLMPipeline>[0]["customConfig"],
              userId: user?.id ?? null,
              onStatus: (text) => sendLine({ type: "status", text }),
            });
            await persistBotMessages({
              userId: user?.id ?? null,
              botId: String(botId || ""),
              userText: lastUserText,
              replyText: String(resultBody.reply || ""),
              isError: status >= 400 || Boolean(resultBody.error),
            });
            sendLine({ type: "final", status, ...resultBody });
          } catch (err) {
            const code =
              (err as NodeJS.ErrnoException)?.code || (err instanceof Error ? err.name : "INTERNAL_ERROR");
            console.error(`[API /api/chat stream] Error (${code}):`, err);
            sendLine({
              type: "final",
              status: 500,
              error: "Unable to process your request right now. Please try again.",
            });
          } finally {
            controller.close();
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
        },
      });
    }

    const { status, body: resultBody } = await runLLMPipeline({
      botId,
      messages,
      level,
      customConfig: customConfig as Parameters<typeof runLLMPipeline>[0]["customConfig"],
      userId: user?.id ?? null,
    });
    await persistBotMessages({
      userId: user?.id ?? null,
      botId: String(botId || ""),
      userText: lastUserText,
      replyText: String(resultBody.reply || ""),
      isError: status >= 400 || Boolean(resultBody.error),
    });
    return NextResponse.json(resultBody, { status });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code || (err instanceof Error ? err.name : "INTERNAL_ERROR");
    console.error(`[API /api/chat] Unhandled error (${code}):`, err);
    return NextResponse.json(
      { error: "Unable to process your request right now. Please try again." },
      { status: 500 }
    );
  }
}
