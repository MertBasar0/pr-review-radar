// Bridge owns dispatch and browser recovery. Keep its connection, dispatch claim
// and stall timers alive across wait slices for this one operator-approved turn.
export async function followRoboTurn(service, first, save) {
  const identity = { handoffId: first.handoffId, expectedTurnId: first.turnId };
  let result = first;
  while (await save(result) === "pending") {
    result = await service.attachHandoff({ ...identity, waitBudgetMs: 30_000 });
  }
}

export function pendingRoboMessage(result) {
  if (result.orchestratorDirective?.condition === "request_typed_unsent") {
    return "Görev Robo sohbetine yazıldı. Gönderim henüz doğrulanmadı.";
  }
  if (result.dispatchState === "prepared") return "Görev hazır. Robo sohbetine gönderim bekleniyor.";
  if (result.dispatchState === "dispatched") return "Görev Robo sohbetine ulaştı. Yanıt bekleniyor.";
  return "Robo sohbetine gönderim henüz doğrulanmadı.";
}
