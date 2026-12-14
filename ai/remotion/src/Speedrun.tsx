import { TvPowerOff } from "./tv-power-off.element";
import { PlayOfTheGame } from "./play-of-the-game.element";
import { AbsoluteFill, Composition, Sequence } from "remotion";
import { HookPunch } from "@/components/remocn/hook-punch";
import { PovSetup } from "@/components/remocn/pov-setup";
import { SpeedrunTimer } from "@/components/remocn/speedrun-timer";
import { CrumpleToss } from "@/components/remocn/crumple-toss";
import { UpvoteBurst } from "@/components/remocn/upvote-burst";

// [start, length] per scene, 30fps. Lengths = component's natural length + a short hold.
const HOOK = [0, 110];
const POV = [110, 130];
const TIMER = [240, 180];
const CRUMPLE = [420, 100];
const PLAY = [520, 105];
const UPVOTE = [625, 180];

const TOTAL = UPVOTE[0] + UPVOTE[1];

export const SpeedrunComposition = () => {
  return (
    <Composition
      id="Speedrun"
      component={Speedrun}
      durationInFrames={TOTAL}
      fps={30}
      width={1080}
      height={1920}
    />
  );
};

const PlanCard: React.FC = () => (
  <div
    style={{
      width: 760,
      height: 560,
      background: "#fffdf6",
      borderRadius: 16,
      padding: 56,
      boxSizing: "border-box",
      fontFamily: "Georgia, serif",
      color: "#1c1917",
      boxShadow: "0 30px 60px rgba(0,0,0,0.35)",
    }}
  >
    <div style={{ fontSize: 64, fontWeight: 700, marginBottom: 32 }}>
      Plano de segunda
    </div>
    {["Acordar 6h", "Academia", "Café da manhã", "Chegar cedo"].map((t) => (
      <div key={t} style={{ fontSize: 52, lineHeight: 1.6 }}>
        ☐ {t}
      </div>
    ))}
  </div>
);

export const Speedrun: React.FC = () => {
  return (
    <AbsoluteFill style={{ backgroundColor: "#0b0b0f" }}>
      <Sequence name="Hook" from={HOOK[0]} durationInFrames={HOOK[1]}>
        <HookPunch
          stop="Recorde"
          scroll="mundial."
          lead="Sair de casa em"
          payoff="2:30"
        />
      </Sequence>

      <Sequence name="POV" from={POV[0]} durationInFrames={POV[1]}>
        <PovSetup
          setup="o despertador tocou e você apertou soneca 4 vezes"
          lead="hora do"
          punch="speedrun."
          scale={0.7}
        />
      </Sequence>

      <Sequence name="Timer" from={TIMER[0]} durationInFrames={TIMER[1]}>
        <SpeedrunTimer
          category="Sair de casa · Segunda · Any%"
          splits={[
            { name: "Levantar", time: 20, pb: 15 },
            { name: "Achar a meia", time: 67, pb: 40 },
            { name: "Café derramado", time: 92, pb: 95 },
            { name: "Chave (tava na mão)", time: 150, pb: 160 },
          ]}
          banner="Recorde pessoal"
          pbLabel="Melhor tempo"
          logo={<span style={{ fontSize: "1em" }}>🏃</span>}
        />
      </Sequence>

      <Sequence name="Crumple" from={CRUMPLE[0]} durationInFrames={CRUMPLE[1]}>
        <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
          <CrumpleToss width={760} height={560} at={60}>
            <PlanCard />
          </CrumpleToss>
        </AbsoluteFill>
      </Sequence>

      <PlayOfTheGame
        name="Play of the game"
        from={PLAY[0]}
        durationInFrames={PLAY[1]}
        style={{ position: "absolute" }}
        title="Jogada do dia"
        role="Atrasado pro"
        stat="Pegou o ônibus andando"
        highlight="ônibus andando"
        badge={false}
        logo={<span style={{ fontSize: 200, lineHeight: 1 }}>🚌</span>}
      />

      <Sequence name="Upvote + power off" from={UPVOTE[0]} durationInFrames={UPVOTE[1]}>
        <TvPowerOff delay={150} durationInFrames={24}>
          <UpvoteBurst
            title="Mais atrasados de hoje"
            dateLabel="Seg, 14 dez"
            badgeLabel="Recorde pessoal"
            votesLabel="likes em 24 horas"
            theme="dark"
            product={{ name: "Você", tagline: "Saiu de casa em 2:30", topic: "Segunda", glyph: "bolt" }}
            rivals={[
              { name: "Seu chefe", tagline: "Chegou antes de todo mundo", topic: "Pontual", votes: 980 },
              { name: "Colega", tagline: "Home office de pijama", topic: "Remoto", votes: 760 },
              { name: "Motorista", tagline: "Esperou 2 segundos", topic: "Herói", votes: 540 },
              { name: "Gato", tagline: "Derrubou a chave", topic: "Vilão", votes: 120 },
            ]}
            scale={1.1}
            startRank={4}
            startVotes={300}
            endVotes={1300}
          />
        </TvPowerOff>
      </Sequence>
    </AbsoluteFill>
  );
};
