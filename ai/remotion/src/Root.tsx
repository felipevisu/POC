import { MyComposition } from "./Composition";
import { SpeedrunComposition } from "./Speedrun";

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <MyComposition />
      <SpeedrunComposition />
    </>
  );
};
