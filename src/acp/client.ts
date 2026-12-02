import * as acp from "@agentclientprotocol/sdk";

export interface AcpClient {
	sessionUpdate(params: acp.SessionNotification): Promise<void>;
	requestPermission(
		params: acp.RequestPermissionRequest,
	): Promise<acp.RequestPermissionResponse>;
	createElicitation(
		params: acp.CreateElicitationRequest,
	): Promise<acp.CreateElicitationResponse>;
	readTextFile?(
		params: acp.ReadTextFileRequest,
	): Promise<acp.ReadTextFileResponse>;
	writeTextFile?(
		params: acp.WriteTextFileRequest,
	): Promise<acp.WriteTextFileResponse>;
}

export function wrapAcpClient(client: acp.AgentContext): AcpClient {
	return {
		sessionUpdate: (params) =>
			client.notify(acp.methods.client.session.update, params),
		requestPermission: (params) =>
			client.request(acp.methods.client.session.requestPermission, params),
		createElicitation: (params) =>
			client.request(acp.methods.client.elicitation.create, params),
		readTextFile: (params) =>
			client.request(acp.methods.client.fs.readTextFile, params),
		writeTextFile: (params) =>
			client.request(acp.methods.client.fs.writeTextFile, params),
	};
}
