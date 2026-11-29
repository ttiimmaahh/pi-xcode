import * as acp from "@agentclientprotocol/sdk/unstable";

export interface AcpClient {
	sessionUpdate(params: acp.SessionNotification): Promise<void>;
	requestPermission(
		params: acp.RequestPermissionRequest,
	): Promise<acp.RequestPermissionResponse>;
	createElicitation(
		params: acp.CreateElicitationRequest,
	): Promise<acp.CreateElicitationResponse>;
}

export function wrapAcpClient(client: acp.AgentContext): AcpClient {
	return {
		sessionUpdate: (params) =>
			client.notify(acp.methods.client.session.update, params),
		requestPermission: (params) =>
			client.request(acp.methods.client.session.requestPermission, params),
		createElicitation: (params) =>
			client.request(acp.methods.client.elicitation.create, params),
	};
}
