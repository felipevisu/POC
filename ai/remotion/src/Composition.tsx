import { VerticalBarChart } from "./vertical-bar-chart.element";
import { LineChart } from "./line-chart.element";
import { PieChart } from "./pie-chart.element";
import { AbsoluteFill, Composition, Sequence } from "remotion";

const SCENE = 120;

const scenes = [
  { title: "Most used AI assistants (share %)", Chart: PieChart },
  { title: "Claude monthly users", Chart: LineChart },
  { title: "Flagship price, $ per 1M output tokens", Chart: VerticalBarChart },
];

export const MyComposition = () => {
  return (
    <Composition
      id="MyComp"
      component={MyComponent}
      durationInFrames={SCENE * scenes.length}
      fps={30}
      width={1920}
      height={1080}
    />
  );
};

export const MyComponent: React.FC = () => {
  return (
    <AbsoluteFill style={{ backgroundColor: "#f5f6f7" }}>
      {scenes.map(({ title, Chart }, i) => (
        <Sequence key={title} name={title} from={i * SCENE} durationInFrames={SCENE}>
          <Chart
            durationInFrames={SCENE}
            name={title}
            from={0}
            style={{ position: "absolute", paddingTop: 140 }}
          />
          <div
            style={{
              position: "absolute",
              top: 56,
              width: "100%",
              textAlign: "center",
              fontFamily: "Inter, sans-serif",
              fontSize: 56,
              fontWeight: 800,
              color: "#111827",
            }}
          >
            {title}
          </div>
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};
