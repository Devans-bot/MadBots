import { NextResponse } from "next/server";
import { getServerUser } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase";

const GOAL_PLAN_NAME = "Daily Macros Goal";

export async function GET() {
  const user = await getServerUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = getSupabaseAdmin();
  if (!admin) return NextResponse.json({ error: "Database unavailable" }, { status: 500 });

  const { data } = await admin
    .from("meal_plans")
    .select("target_kcal, total_kcal")
    .eq("user_id", user.id)
    .eq("name", GOAL_PLAN_NAME)
    .eq("is_active", true)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  return NextResponse.json({
    kcalGoal: data?.target_kcal != null ? Number(data.target_kcal) : null,
    proteinGoal: data?.total_kcal != null ? Number(data.total_kcal) : null,
  });
}

export async function POST(req: Request) {
  const user = await getServerUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = getSupabaseAdmin();
  if (!admin) return NextResponse.json({ error: "Database unavailable" }, { status: 500 });

  const body = await req.json().catch(() => null);
  const kcalGoal = Number(body?.kcalGoal);
  const proteinGoal = Number(body?.proteinGoal);

  if (!Number.isFinite(kcalGoal) || kcalGoal <= 0 || !Number.isFinite(proteinGoal) || proteinGoal < 0) {
    return NextResponse.json(
      { error: "Enter valid positive numbers for calories and protein." },
      { status: 400 }
    );
  }

  // Deactivate previous saved goals with this name
  await admin
    .from("meal_plans")
    .update({ is_active: false })
    .eq("user_id", user.id)
    .eq("name", GOAL_PLAN_NAME);

  const { error } = await admin.from("meal_plans").insert({
    user_id: user.id,
    name: GOAL_PLAN_NAME,
    target_kcal: Math.round(kcalGoal),
    total_kcal: Math.round(proteinGoal * 10) / 10,
    is_active: true,
  });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({
    kcalGoal: Math.round(kcalGoal),
    proteinGoal: Math.round(proteinGoal * 10) / 10,
  });
}
