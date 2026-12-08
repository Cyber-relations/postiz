import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { toybacoSourceArchiveUrl } from '@gitroom/nestjs-libraries/toybaco/source-archive-offer';

// The corresponding source (AGPL-3.0) of the running build, for everyone who uses the service over the
// network, signed in or not. This controller is not in the authenticated controller list, so it reads no
// session; nginx limits each client address to a few requests a minute, since each link starts a download.
@Controller('/toybaco/source')
export class ToybacoSourceController {
  @Get('/')
  async source(@Res() response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    const location = await toybacoSourceArchiveUrl();
    if (!location) {
      response
        .status(503)
        .type('text/plain; charset=utf-8')
        .send('対応ソースを確認できません。時間をおいて再度お試しください。');
      return;
    }
    response.redirect(302, location);
  }
}
