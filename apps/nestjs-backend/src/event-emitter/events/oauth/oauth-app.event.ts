import { Events } from '../event.enum';

export class OAuthAppTokenIssueEvent {
  public readonly name = Events.OAUTH_APP_TOKEN_ISSUE;

  constructor(
    public readonly clientId: string,
    public readonly userId: string,
    // The token request's `X-Teable-Client` (origin.client), e.g. `cli/0.6.59; host=claude-code`.
    public readonly client?: string
  ) {}
}
