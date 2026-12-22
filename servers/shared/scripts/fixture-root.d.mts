export interface FixtureRoot {container:string;state:string;home:string;agent:string}
export function prepareFixtureRoot(raw:string):FixtureRoot;
export function assertFixtureRoot(state:string):FixtureRoot;
export function bindFixtureInstallation(state:string,installationId:string):void;
