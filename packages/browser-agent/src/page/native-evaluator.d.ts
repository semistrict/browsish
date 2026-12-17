declare module "virtual:loopin-native-evaluator" {
  export const evaluateJsInJs: typeof import("./js-interpreter").evaluateJsInJs | undefined;
}
